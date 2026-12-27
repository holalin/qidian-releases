#!/usr/bin/env node
/**
 * Sync latest GitHub Releases from holalin/qidian-releases into
 * Qidian Studio's Supabase `public.projects` table.
 *
 * Environment variables:
 *   GITHUB_REPOSITORY         - e.g. "holalin/qidian-releases"
 *   GITHUB_TOKEN              - optional for public repos, avoids rate limits
 *   GITHUB_EVENT_NAME         - "release" | "workflow_dispatch"
 *   INPUT_TAG                 - optional explicit release tag to force-sync
 *   SUPABASE_URL              - e.g. "https://higmyzqypnthopbxrozi.supabase.co"
 *   SUPABASE_SERVICE_ROLE_KEY - Supabase service_role key (bypasses RLS)
 *   QIDIAN_DL_BASE            - Cloudflare Worker mirror base URL
 *   DRY_RUN                   - set to "true" to preview without patching Supabase
 */

import fs from 'node:fs';

const REPO = process.env.GITHUB_REPOSITORY || 'holalin/qidian-releases';
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const INPUT_TAG = (process.env.INPUT_TAG || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const WORKER_BASE = (process.env.QIDIAN_DL_BASE || 'https://qidian-dl.zhelin513.workers.dev')
  .trim()
  .replace(/\/+$/, '');
const DRY_RUN = process.env.DRY_RUN === 'true';

/**
 * Product-to-Supabase mapping.
 * Adding a new desktop product only requires adding one entry here.
 */
const PRODUCTS = [
  {
    name: 'LumiDoter 灵点',
    projectId: 'cae33690-5f19-4805-9f7a-5333d35503b8',
    assetPattern: /^LumiDoter-Setup-.*\.zip$/i,
  },
  {
    name: '奇点光标合成机',
    projectId: 'fa593ce6-4bf0-420e-b1b9-b07e55039a25',
    assetPattern: /^QidianCursorSynth-Setup-.*\.zip$/i,
  },
];

function ghHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'qidian-releases-sync/1.0',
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

function findMatchingAsset(release, pattern) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  return assets.find((a) => a && typeof a.name === 'string' && pattern.test(a.name)) || null;
}

async function resolveTargets() {
  if (INPUT_TAG) {
    console.log(`Explicit tag requested: ${INPUT_TAG}`);
    const release = await fetchJson(
      `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(INPUT_TAG)}`,
      ghHeaders(),
    );
    const matches = [];
    for (const product of PRODUCTS) {
      const asset = findMatchingAsset(release, product.assetPattern);
      if (asset) {
        matches.push({ product, release, asset });
      }
    }
    if (matches.length === 0) {
      throw new Error(
        `Tag "${INPUT_TAG}" has no assets matching any configured product (${PRODUCTS.map((p) => p.name).join(', ')}).`,
      );
    }
    return matches;
  }

  // Fetch recent releases and pick the newest published (non-draft, non-prerelease) release per product.
  // This guarantees editing an older release will never roll back the website.
  const releases = await fetchJson(
    `https://api.github.com/repos/${REPO}/releases?per_page=50`,
    ghHeaders(),
  );

  const stableReleases = (Array.isArray(releases) ? releases : [])
    .filter((r) => !r.draft && !r.prerelease)
    .sort((a, b) => new Date(b.published_at || b.created_at || 0) - new Date(a.published_at || a.created_at || 0));

  const matches = [];
  for (const product of PRODUCTS) {
    for (const release of stableReleases) {
      const asset = findMatchingAsset(release, product.assetPattern);
      if (asset) {
        matches.push({ product, release, asset });
        break;
      }
    }
  }
  return matches;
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
  if (!DRY_RUN) {
    const missing = [];
    if (!SUPABASE_URL) missing.push('SUPABASE_URL');
    if (!SUPABASE_SERVICE_ROLE_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY');
    if (missing.length > 0) {
      throw new Error(
        `Missing required GitHub Actions secrets: ${missing.join(', ')}. ` +
          'Please configure them in Repository Settings -> Secrets and variables -> Actions.',
      );
    }
  }

  const targets = await resolveTargets();
  if (targets.length === 0) {
    console.log('No matching stable releases found to sync.');
    return;
  }

  const summaryLines = [
    `## 奇点码坊官网下载链接同步结果${DRY_RUN ? ' (DRY RUN)' : ''}`,
    '',
    '| 产品 | Release Tag | 文件名 | GitHub 直链 | Worker 国内备用链 |',
    '| --- | --- | --- | --- | --- |',
  ];

  for (const { product, release, asset } of targets) {
    const tag = release.tag_name;
    const fileName = asset.name;
    const externalUrl = asset.browser_download_url;
    const mirrorUrl = `${WORKER_BASE}/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;

    const payload = {
      file_name: fileName,
      external_download_url: externalUrl,
      mirror_download_url: mirrorUrl,
    };

    console.log(`\n[${product.name}] -> tag=${tag}, file=${fileName}`);
    console.log(`  external_download_url: ${externalUrl}`);
    console.log(`  mirror_download_url:   ${mirrorUrl}`);

    if (DRY_RUN) {
      console.log(`  [DRY RUN] Skipping Supabase PATCH for project ${product.projectId}`);
    } else {
      const updated = await patchSupabaseProject(product.projectId, payload);
      console.log(`  Updated Supabase project "${updated.title}" (${updated.id})`);
    }

    summaryLines.push(
      `| ${product.name} | \`${tag}\` | \`${fileName}\` | [GitHub](${externalUrl}) | [Worker](${mirrorUrl}) |`,
    );
  }

  writeSummary(summaryLines);
}

main().catch((err) => {
  console.error(`Sync failed: ${err.message}`);
  process.exit(1);
});
