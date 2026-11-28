import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const [, , mediaCommit, outputPath] = process.argv;
const repository = process.env.GITHUB_REPOSITORY ?? 'ljw1004/oneplay-test';
const objectId = /^[0-9a-f]{40}$/;
const isRegularFile = ({ type, mode }) => type === 'blob' && ['100644', '100755'].includes(mode);

/** Read Git metadata without transferring recordings to the build runner. */
async function github(path) {
    const headers = { Accept: 'application/vnd.github+json' };
    if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
    const response = await fetch(`https://api.github.com/repos/${repository}/git/${path}`, {
        headers, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub ${path} returned HTTP ${response.status}`);
    return response.json();
}

/** An incomplete listing can never replace the published snapshot. */
async function readTree(ref) {
    const { tree, truncated } = await github(`trees/${ref}`);
    if (truncated !== false || !Array.isArray(tree)) throw new Error('GitHub returned an incomplete tree');
    return tree;
}

/** Preserve original paths while rejecting spellings that a native client cannot distinguish. */
function recordPath(path, spellings) {
    const parts = path.split('/');
    if (!path.isWellFormed() || /[\\\u0000-\u001f\u007f]/.test(path) || parts.some(part => !part || part === '.' || part === '..')) {
        throw new Error(`Invalid path ${JSON.stringify(path)}`);
    }
    let prefix = '';
    for (const part of parts) {
        prefix += '/' + part;
        const normalized = prefix.normalize('NFC');
        const previous = spellings.get(normalized);
        if (previous !== undefined && previous !== prefix) throw new Error(`Ambiguous path ${JSON.stringify(path)}`);
        spellings.set(normalized, prefix);
    }
}

if (!objectId.test(mediaCommit ?? '') || !outputPath) {
    throw new Error('Usage: node scripts/build-demo-music-index.mjs <40-character commit SHA> <output file>');
}
const root = await readTree(mediaCommit);
const music = root.find(entry => entry.path === 'Music' && entry.type === 'tree');
if (!music || !objectId.test(music.sha)) throw new Error('The commit must contain a Music directory');
const credits = root.find(entry => entry.path === 'credits.txt' && isRegularFile(entry) && entry.size > 0);
if (!credits || !objectId.test(credits.sha)) throw new Error('The commit must contain a nonempty credits.txt file');
const creditsBlob = await github(`blobs/${credits.sha}`);
if (creditsBlob.encoding !== 'base64' || typeof creditsBlob.content !== 'string' ||
    !Buffer.from(creditsBlob.content, 'base64').toString('utf8').trim()) {
    throw new Error('The commit must contain a nonempty credits.txt file');
}
const spellings = new Map();
const paths = new Set();
const folders = new Set();
const tracks = [];
for (const entry of await readTree(`${music.sha}?recursive=1`)) {
    if (!isRegularFile(entry) || !/\.mp3$/i.test(entry.path)) continue;
    const { path, size: bytes, sha: blob } = entry;
    recordPath(path, spellings);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || !objectId.test(blob) || paths.has(path) || folders.has(path)) {
        throw new Error(`Invalid MP3 entry ${JSON.stringify(path)}`);
    }
    // The Git LFS pointer spec limits pointers to fewer than 1,024 bytes.
    if (bytes < 1024) {
        const body = await github(`blobs/${blob}`);
        if (body.encoding !== 'base64' || typeof body.content !== 'string') throw new Error('Invalid small blob response');
        const content = Buffer.from(body.content, 'base64').toString('utf8');
        if (/^version https:\/\/(git-lfs|hawser)\.github\.com\/spec\/v1[\r\n]/.test(content)) {
            throw new Error(`Demo tracks must be regular Git blobs: ${JSON.stringify(path)}`);
        }
    }
    // Also reject contradictory API/fixture rows before either consumer sees them.
    for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {
        const parent = path.slice(0, end);
        if (paths.has(parent)) throw new Error(`Track is also a folder: ${JSON.stringify(parent)}`);
        folders.add(parent);
    }
    paths.add(path);
    tracks.push({ path, bytes, blob });
}
if (!tracks.length) throw new Error('Music must contain at least one MP3');
tracks.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

await mkdir(dirname(outputPath), { recursive: true });
const index = JSON.stringify({ schemaVersion: 1, mediaCommit, tracks }) + '\n';
await writeFile(outputPath, index);
console.log(`Wrote ${tracks.length} tracks (${Buffer.byteLength(index)} catalog bytes) to ${outputPath}`);
