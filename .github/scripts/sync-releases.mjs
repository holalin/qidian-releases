#!/usr/bin/env node
/**
 * Automatically sync latest GitHub Releases from holalin/qidian-releases into
 * Qidian Studio's Supabase `public.projects` table.
 *
 * Zero-config auto-discovery for new projects:
 *   1. Reads all projects from Supabase `public.projects`.
 *   2. For each project managed by this releases repo (either its `external_download_url`
 *      points to this repo, its `mirror_download_url` points to `QIDIAN_DL_BASE`, or it has
 *      no `file_url`/`external_download_url` yet and its `file_name` matches a release asset),
 *      derives a normalized `{ prefix, ext }` key from the installer filename
 *      (e.g. "LumiDoter-Setup-1.0.5.zip" or "LumiDoter-Setup.zip" -> "lumidoter-setup" + ".zip").
 *   3. Matches the newest stable (non-draft, non-prerelease) GitHub Release asset with the
 *      same `{ prefix, ext }` key and updates `file_name`, `external_download_url`, and
 *      `mirror_download_url` if changed.
 *
 * Environment variables:
 *   GITHUB_REPOSITORY         - e.g. "holalin/qidian-releases"
 *   GITHUB_TOKEN              - optional for public repos, avoids rate limits
 *   INPUT_TAG                 - optional explicit release tag to force-sync
 *   SUPABASE_URL              - e.g. "https://higmyzqypnthopbxrozi.supabase.co"
 *   SUPABASE_SERVICE_ROLE_KEY - Supabase service_role key (bypasses RLS)
 *   SUPABASE_ANON_KEY         - optional read-only key used only when DRY_RUN=true
 *   QIDIAN_DL_BASE            - Cloudflare Worker mirror base URL
 *   DRY_RUN                   - set to "true" to preview without patching Supabase
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = process.env.GITHUB_REPOSITORY || 'holalin/qidian-releases';
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const INPUT_TAG = (process.env.INPUT_TAG || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_READ_KEY = SUPABASE_SERVICE_ROLE_KEY || (process.env.SUPABASE_ANON_KEY || '').trim();
const WORKER_BASE = (process.env.QIDIAN_DL_BASE || 'https://qidian-dl.zhelin513.workers.dev')
  .trim()
  .replace(/\/+$/, '');
const DRY_RUN = process.env.DRY_RUN === 'true';

/**
 * Optional explicit overrides by project ID (rarely needed; auto-discovery handles
 * standard "<ProductName>-Setup-<version>.zip" / "<ProductName>-<version>.zip" names).
 */
const OVERRIDES = {
  // 'project-uuid': /^CustomAsset-.*\.zip$/i,
};

const ASSET_EXT_RE = /(\.(?:zip|exe|msi|dmg|pkg|AppImage|tar\.gz|7z))$/i;

function ghHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'qidian-releases-sync/2.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }
  return headers;
}

async function fetchJson(url, headers) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : null;
}

/**
 * Extract a stable `{ prefix, ext }` key from an installer filename or URL.
 * Examples:
 *   "LumiDoter-Setup-1.0.5.zip"         -> { prefix: "lumidoter-setup", ext: ".zip" }
 *   "LumiDoter-Setup.zip"               -> { prefix: "lumidoter-setup", ext: ".zip" }
 *   "QidianCursorSynth-Setup-5.0.0.zip" -> { prefix: "qidiancursorsynth-setup", ext: ".zip" }
 *   "MyApp-v2.1.0-win-x64.exe"          -> { prefix: "myapp", ext: ".exe" }
 *   "MyApp-v2.zip"                      -> { prefix: "myapp", ext: ".zip" }
 */
export function parseAssetKey(fileNameOrUrl) {
  if (!fileNameOrUrl || typeof fileNameOrUrl !== 'string') return null;
  let tail = fileNameOrUrl.trim().split('?')[0].split('#')[0].split('/').pop() || '';
  try {
    tail = decodeURIComponent(tail);
  } catch {
    // keep raw tail if malformed URI sequence
  }
  const extMatch = tail.match(ASSET_EXT_RE);
  if (!extMatch) return null;
  const ext = extMatch[1].toLowerCase();
  const base = tail.slice(0, -ext.length);
  const stripped = base
    .replace(/[-_.\s]+(?:v\d+(?:\.\d+)*|\d+(?:\.\d+)+)(?:[-_.\s][a-zA-Z0-9._-]+)?$/i, '')
    .replace(/[-_.\s]+$/, '');
  if (!stripped || stripped.length < 2) return null;
  return { prefix: stripped.toLowerCase(), ext };
}

function sameAssetKey(a, b) {
  return Boolean(a && b && a.prefix === b.prefix && a.ext === b.ext);
}

function isUrlForThisRepo(url) {
  if (!url || typeof url !== 'string') return false;
  const normalized = url.trim().toLowerCase();
  return (
    normalized.startsWith(`https://github.com/${REPO.toLowerCase()}/releases/download/`) ||
    normalized.startsWith(`${WORKER_BASE.toLowerCase()}/`)
  );
}

/**
 * Determine whether a Supabase project row should be synced from this releases repo,
 * and return its matcher function `(assetName) => boolean`, or `null` to skip.
 */
function buildProjectMatcher(project) {
  const overrideRe = OVERRIDES[project.id];
  if (overrideRe) {
    return {
      source: 'override',
      label: String(overrideRe),
      matches: (assetName) => overrideRe.test(assetName),
    };
  }

  const extUrl = (project.external_download_url || '').trim();
  const mirrorUrl = (project.mirror_download_url || '').trim();
  const fileUrl = (project.file_url || '').trim();
  const fileName = (project.file_name || '').trim();

  // Case 1: external_download_url or mirror_download_url already points to this releases repo / worker
  if (isUrlForThisRepo(extUrl) || isUrlForThisRepo(mirrorUrl)) {
    const key =
      (isUrlForThisRepo(extUrl) && parseAssetKey(extUrl)) ||
      (isUrlForThisRepo(mirrorUrl) && parseAssetKey(mirrorUrl)) ||
      parseAssetKey(fileName);
    if (!key) return null;
    return {
      source: 'url',
      label: `${key.prefix}*${key.ext}`,
      matches: (assetName) => sameAssetKey(parseAssetKey(assetName), key),
    };
  }

  // Case 2: brand-new project with no external URL and no B2/static file_url yet,
  // but user filled a placeholder installer filename like "NewApp-Setup.zip"
  if (!extUrl && !fileUrl && fileName) {
    const key = parseAssetKey(fileName);
    if (!key) return null;
    return {
      source: 'file_name',
      label: `${key.prefix}*${key.ext}`,
      matches: (assetName) => sameAssetKey(parseAssetKey(assetName), key),
    };
  }

  // Otherwise (third-party external URL or B2/static local file): do not touch
  return null;
}

async function fetchSupabaseProjects() {
  const url =
    `${SUPABASE_URL}/rest/v1/projects` +
    '?select=id,title,file_name,file_url,external_download_url,mirror_download_url' +
    '&order=sort_order.asc,created_at.desc';
  const rows = await fetchJson(url, {
    apikey: SUPABASE_READ_KEY,
    Authorization: `Bearer ${SUPABASE_READ_KEY}`,
  });
  return Array.isArray(rows) ? rows : [];
}

async function fetchCandidateReleases() {
  if (INPUT_TAG) {
    console.log(`Explicit tag requested: ${INPUT_TAG}`);
    const release = await fetchJson(
      `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(INPUT_TAG)}`,
      ghHeaders(),
    );
    return release ? [release] : [];
  }

  const releases = await fetchJson(
    `https://api.github.com/repos/${REPO}/releases?per_page=100`,
    ghHeaders(),
  );

  return (Array.isArray(releases) ? releases : [])
    .filter((r) => !r.draft && !r.prerelease)
    .sort(
      (a, b) =>
        new Date(b.published_at || b.created_at || 0) -
        new Date(a.published_at || a.created_at || 0),
    );
}

function findNewestMatch(releases, matcher) {
  for (const release of releases) {
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((a) => a && typeof a.name === 'string' && matcher.matches(a.name));
    if (asset) {
      return { release, asset };
    }
  }
  return null;
}

async function patchSupabaseProject(projectId, payload) {
  const url = `${SUPABASE_URL}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Supabase PATCH failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }
  const rows = text ? JSON.parse(text) : [];
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error(`Expected 1 updated row for project ${projectId}, got ${rows.length}.`);
  }
  return rows[0];
}

function writeSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, lines.join('\n') + '\n', 'utf8');
}

async function main() {
  const missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL');
  if (!DRY_RUN && !SUPABASE_SERVICE_ROLE_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (DRY_RUN && !SUPABASE_READ_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY or SUPABASE_ANON_KEY');
  if (missing.length > 0) {
    throw new Error(
      `Missing required secrets: ${missing.join(', ')}. ` +
        'Please configure them in Repository Settings -> Secrets and variables -> Actions.',
    );
  }

  const [projects, releases] = await Promise.all([
    fetchSupabaseProjects(),
    fetchCandidateReleases(),
  ]);

  console.log(`Loaded ${projects.length} project(s) from Supabase and ${releases.length} candidate release(s) from ${REPO}.`);

  const summaryLines = [
    `## 奇点码坊官网下载链接自动同步结果${DRY_RUN ? ' (DRY RUN)' : ''}`,
    '',
    '| 作品 | 匹配规则 | Release Tag | 文件名 | 状态 | 链接 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];

  let matchedCount = 0;

  for (const project of projects) {
    const matcher = buildProjectMatcher(project);
    if (!matcher) {
      console.log(`- [SKIP] "${project.title}" (${project.id}): not linked to ${REPO}`);
      continue;
    }

    const found = findNewestMatch(releases, matcher);
    if (!found) {
      console.log(`- [NO MATCH] "${project.title}" (${project.id}) pattern=${matcher.label}`);
      continue;
    }

    matchedCount += 1;
    const { release, asset } = found;
    const tag = release.tag_name;
    const fileName = asset.name;
    const externalUrl = asset.browser_download_url;
    const mirrorUrl = `${WORKER_BASE}/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;

    const unchanged =
      project.file_name === fileName &&
      project.external_download_url === externalUrl &&
      project.mirror_download_url === mirrorUrl;

    if (unchanged) {
      console.log(`- [UP-TO-DATE] "${project.title}" -> ${tag} (${fileName})`);
      summaryLines.push(
        `| ${project.title} | \`${matcher.label}\` | \`${tag}\` | \`${fileName}\` | 已是最新 | [GitHub](${externalUrl}) / [Worker](${mirrorUrl}) |`,
      );
      continue;
    }

    const payload = {
      file_name: fileName,
      external_download_url: externalUrl,
      mirror_download_url: mirrorUrl,
    };

    console.log(`- [SYNC] "${project.title}" (${project.id}) -> ${tag} (${fileName})`);
    console.log(`    external_download_url: ${externalUrl}`);
    console.log(`    mirror_download_url:   ${mirrorUrl}`);

    if (DRY_RUN) {
      console.log('    [DRY RUN] Skipping Supabase PATCH');
    } else {
      await patchSupabaseProject(project.id, payload);
      console.log('    Updated Supabase successfully');
    }

    summaryLines.push(
      `| ${project.title} | \`${matcher.label}\` | \`${tag}\` | \`${fileName}\` | ${DRY_RUN ? '待更新 (Dry Run)' : '已更新'} | [GitHub](${externalUrl}) / [Worker](${mirrorUrl}) |`,
    );
  }

  if (matchedCount === 0) {
    console.log('No projects matched any candidate release assets.');
  }

  writeSummary(summaryLines);
}

// Allow importing `parseAssetKey` in unit tests without executing `main()`
const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`Sync failed: ${err.message}`);
    process.exit(1);
  });
}
