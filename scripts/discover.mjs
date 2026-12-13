import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import yaml from 'js-yaml';

const TOPICS = [
  'claude-skill',
  'claude-skills',
  'agent-skill',
  'agent-skills',
  'ai-skill',
  'ai-skills',
  'skills',
  'skill',
];

const MAX_PAGES = parseInt(process.env.MAX_PAGES || '1', 10);
const MAX_RETRY_WAIT_MS = 5 * 60 * 1000;

// ============ 发现策略 ============
// 每个策略返回 { q: string, sort: 'stars' | 'updated' }。
// 每轮随机选一个（排除上一轮用过的），多轮下来从不同角度覆盖仓库空间。
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().split('T')[0];
}

const STRATEGIES = [
  {
    name: 'updated-recent',
    desc: '最近 30 天有 push 的仓库，按更新时间排序',
    buildQuery: (topic) => ({
      q: `topic:${topic} pushed:>${daysAgo(30)}`,
      sort: 'updated',
    }),
  },
  {
    name: 'created-recent',
    desc: '最近 90 天创建的仓库，按 star 排序',
    buildQuery: (topic) => ({
      q: `topic:${topic} created:>${daysAgo(90)}`,
      sort: 'stars',
    }),
  },
  {
    name: 'stars-low',
    desc: '星标 0–50 区间，按更新时间排序',
    buildQuery: (topic) => ({
      q: `topic:${topic} stars:0..50`,
      sort: 'updated',
    }),
  },
  {
    name: 'stars-mid',
    desc: '星标 51–500 区间，按更新时间排序',
    buildQuery: (topic) => ({
      q: `topic:${topic} stars:51..500`,
      sort: 'updated',
    }),
  },
  {
    name: 'default-stars',
    desc: '默认按 star 排序（兜底，抓头部高星仓库）',
    buildQuery: (topic) => ({
      q: `topic:${topic}`,
      sort: 'stars',
    }),
  },
];

// ============ 基础设置 ============
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) {
  console.error('GITHUB_TOKEN is required');
  process.exit(1);
}

const API = 'https://api.github.com';
const HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'skills-nav-crawler',
};

const DB_PATH = path.join('data', 'skills.db');
fs.mkdirSync('data', { recursive: true });
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS skills (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    description     TEXT,
    owner           TEXT NOT NULL,
    repo            TEXT NOT NULL,
    stars           INTEGER DEFAULT 0,
    forks           INTEGER DEFAULT 0,
    size_kb         INTEGER DEFAULT 0,
    topics          TEXT,
    language        TEXT,
    license         TEXT,
    default_branch  TEXT,
    repo_url        TEXT,
    skill_md_url    TEXT,
    readme_url      TEXT,
    zip_url         TEXT,
    frontmatter     TEXT,
    matched_topics  TEXT,
    created_at      TEXT,
    pushed_at       TEXT,
    fetched_at      TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_skills_stars  ON skills(stars DESC);
  CREATE INDEX IF NOT EXISTS idx_skills_pushed ON skills(pushed_at DESC);

  CREATE TABLE IF NOT EXISTS seen (
    full_name     TEXT PRIMARY KEY,
    has_skill_md  INTEGER NOT NULL,
    checked_at    TEXT NOT NULL,
    pushed_at     TEXT
  );

  CREATE TABLE IF NOT EXISTS crawl_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    topics      TEXT,
    found       INTEGER,
    new_added   INTEGER,
    errors      INTEGER
  );
`);

// crawl_runs 加 strategy 列（旧库自动补，新库无需改建表）
{
  const cols = db.prepare(`PRAGMA table_info(crawl_runs)`).all().map((c) => c.name);
  if (!cols.includes('strategy')) {
    db.exec(`ALTER TABLE crawl_runs ADD COLUMN strategy TEXT;`);
    console.log('[migrate] added crawl_runs.strategy');
  }
}

let ftsEnabled = true;
try {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
      id UNINDEXED, name, description, topics,
      content='skills', content_rowid='rowid', tokenize='trigram'
    );
  `);
} catch (err) {
  ftsEnabled = false;
  console.warn('[fts] FTS5 trigram unavailable:', err.message);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RateLimitError extends Error {
  constructor(waitMs) {
    super(`rate limited, reset in ${Math.round(waitMs / 1000)}s`);
    this.waitMs = waitMs;
  }
}

async function ghFetch(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: HEADERS });
    } catch (err) {
      console.warn(`[net] ${err.message}, retrying...`);
      await sleep(3000);
      continue;
    }
    if (res.ok) return res;
    if (res.status === 404) return null;
    if (res.status === 403 || res.status === 429) {
      const retryAfter = res.headers.get('retry-after');
      const reset = res.headers.get('x-ratelimit-reset');
      const remaining = res.headers.get('x-ratelimit-remaining');
      let waitMs = 5000;
      if (retryAfter) waitMs = parseInt(retryAfter, 10) * 1000;
      else if (remaining === '0' && reset) {
        waitMs = Math.max(0, parseInt(reset, 10) * 1000 - Date.now()) + 2000;
      }
      if (waitMs > MAX_RETRY_WAIT_MS) throw new RateLimitError(waitMs);
      console.warn(`[rate] ${res.status}, waiting ${Math.round(waitMs / 1000)}s`);
      await sleep(waitMs);
      continue;
    }
    console.warn(`[http] ${res.status} ${url}`);
    return null;
  }
  return null;
}

// ============ 搜索：接受策略 ============
async function searchTopic(topic, strategy) {
  const { q, sort } = strategy.buildQuery(topic);
  const repos = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${API}/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=100&page=${page}`;
    const res = await ghFetch(url);
    if (!res) break;
    let data;
    try {
      data = await res.json();
    } catch {
      break;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) break;
    repos.push(...items);
    if (items.length < 100) break;
    await sleep(2500);
  }
  return repos;
}

async function fetchSkillMd(owner, repo) {
  const url = `${API}/repos/${owner}/${repo}/contents/SKILL.md`;
  const res = await ghFetch(url);
  if (!res) return null;
  let data;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  if (data.type !== 'file' || typeof data.content !== 'string') return null;
  return Buffer.from(data.content, 'base64').toString('utf-8');
}

async function fetchReadmeUrl(owner, repo) {
  const url = `${API}/repos/${owner}/${repo}/readme`;
  const res = await ghFetch(url);
  if (!res) return null;
  let data;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  return data && typeof data.download_url === 'string' ? data.download_url : null;
}

function parseFrontmatter(md) {
  const m = md.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  try {
    const data = yaml.load(m[1]);
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

const upsertSkill = db.prepare(`
  INSERT INTO skills (
    id, name, description, owner, repo, stars, forks, size_kb, topics,
    language, license, default_branch, repo_url, skill_md_url, readme_url,
    zip_url, frontmatter, matched_topics, created_at, pushed_at, fetched_at
  ) VALUES (
    @id, @name, @description, @owner, @repo, @stars, @forks, @size_kb, @topics,
    @language, @license, @default_branch, @repo_url, @skill_md_url, @readme_url,
    @zip_url, @frontmatter, @matched_topics, @created_at, @pushed_at, @fetched_at
  )
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, description = excluded.description,
    stars = excluded.stars, forks = excluded.forks, size_kb = excluded.size_kb,
    topics = excluded.topics, language = excluded.language, license = excluded.license,
    default_branch = excluded.default_branch, repo_url = excluded.repo_url,
    skill_md_url = excluded.skill_md_url, readme_url = excluded.readme_url,
    zip_url = excluded.zip_url, frontmatter = excluded.frontmatter,
    matched_topics = excluded.matched_topics, created_at = excluded.created_at,
    pushed_at = excluded.pushed_at, fetched_at = excluded.fetched_at
`);

const getSeen = db.prepare('SELECT has_skill_md, pushed_at FROM seen WHERE full_name = ?');
const upsertSeen = db.prepare(`
  INSERT INTO seen (full_name, has_skill_md, checked_at, pushed_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(full_name) DO UPDATE SET
    has_skill_md = excluded.has_skill_md,
    checked_at = excluded.checked_at,
    pushed_at = excluded.pushed_at
`);
const skillExists = db.prepare('SELECT 1 FROM skills WHERE id = ?');
const deleteSkill = db.prepare('DELETE FROM skills WHERE id = ?');
const getLastStrategy = db.prepare(
  `SELECT strategy FROM crawl_runs WHERE strategy IS NOT NULL ORDER BY id DESC LIMIT 1`
);

// ============ 选择策略：随机，排除上一轮用过的 ============
function pickStrategy() {
  const last = getLastStrategy.get()?.strategy;
  const pool = STRATEGIES.filter((s) => s.name !== last);
  const candidates = pool.length > 0 ? pool : STRATEGIES;
  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  return { picked, last };
}

async function main() {
  const startedAt = new Date().toISOString();
  const { picked: strategy, last: lastStrategy } = pickStrategy();

  console.log(`[start] ${startedAt}`);
  console.log(`[topics] ${TOPICS.join(', ')}`);
  console.log(`[pages] MAX_PAGES=${MAX_PAGES}`);
  console.log(`[strategy] ${strategy.name} — ${strategy.desc}` + (lastStrategy ? ` (last: ${lastStrategy})` : ''));

  const repoMap = new Map();
  let rateLimited = false;

  try {
    for (const topic of TOPICS) {
      const sample = strategy.buildQuery(topic);
      console.log(`[query] topic:${topic} => q="${sample.q}" sort=${sample.sort}`);
      const repos = await searchTopic(topic, strategy);
      console.log(`[search] topic:${topic} => ${repos.length}`);
      for (const r of repos) {
        if (!r || !r.full_name) continue;
        if (!repoMap.has(r.full_name)) {
          repoMap.set(r.full_name, { repo: r, matched_topics: [topic] });
        } else {
          repoMap.get(r.full_name).matched_topics.push(topic);
        }
      }
    }
    console.log(`[search] unique repos => ${repoMap.size}`);
  } catch (err) {
    if (err instanceof RateLimitError) {
      console.warn(`[stop] search phase hit rate limit: ${err.message}`);
      console.warn(`[stop] saving partial results from ${repoMap.size} repos`);
      rateLimited = true;
    } else {
      throw err;
    }
  }

  let newAdded = 0;
  let updated = 0;
  let errors = 0;
  let checked = 0;

  if (!rateLimited) {
    try {
      for (const [fullName, entry] of repoMap) {
        const [owner, name] = fullName.split('/');
        if (!owner || !name) continue;
        const repo = entry.repo;

        const cached = getSeen.get(fullName);
        const unchanged =
          cached && cached.pushed_at && repo.pushed_at && cached.pushed_at === repo.pushed_at;
        if (unchanged && cached.has_skill_md !== -1) continue;

        const existed = !!skillExists.get(fullName);
        const md = await fetchSkillMd(owner, name);
        checked++;
        upsertSeen.run(fullName, md ? 1 : 0, new Date().toISOString(), repo.pushed_at || null);
        await sleep(120);

        if (!md) {
          if (existed) {
            deleteSkill.run(fullName);
            console.log(`[remove] ${fullName}`);
          }
          continue;
        }

        const fm = parseFrontmatter(md);
        const branch = repo.default_branch || 'main';

        let readmeUrl = null;
        try {
          readmeUrl = await fetchReadmeUrl(owner, name);
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          console.warn(`[readme] ${fullName}: ${err.message}`);
        }
        await sleep(120);

        const record = {
          id: fullName,
          name: String(fm.name || repo.name || name),
          description: String(fm.description || repo.description || ''),
          owner,
          repo: name,
          stars: repo.stargazers_count || 0,
          forks: repo.forks_count || 0,
          size_kb: repo.size || 0,
          topics: JSON.stringify(repo.topics || []),
          language: repo.language || null,
          license: repo.license?.spdx_id || null,
          default_branch: branch,
          repo_url: repo.html_url,
          skill_md_url: `https://raw.githubusercontent.com/${fullName}/${branch}/SKILL.md`,
          readme_url: readmeUrl,
          zip_url: `https://github.com/${fullName}/archive/refs/heads/${branch}.zip`,
          frontmatter: JSON.stringify(fm),
          matched_topics: JSON.stringify(entry.matched_topics),
          created_at: repo.created_at || null,
          pushed_at: repo.pushed_at || null,
          fetched_at: new Date().toISOString(),
        };

        try {
          upsertSkill.run(record);
          if (existed) updated++;
          else newAdded++;
        } catch (err) {
          errors++;
          console.warn(`[db] ${fullName}: ${err.message}`);
        }
      }
    } catch (err) {
      if (err instanceof RateLimitError) {
        console.warn(`[stop] processing hit rate limit: ${err.message}`);
        console.warn(`[stop] progress saved: checked=${checked}`);
        rateLimited = true;
      } else {
        throw err;
      }
    }
  }

  if (ftsEnabled) {
    try {
      db.exec(`INSERT INTO skills_fts(skills_fts) VALUES('rebuild');`);
      console.log('[fts] rebuilt');
    } catch (err) {
      console.warn('[fts] rebuild failed:', err.message);
    }
  }

  db.prepare(`
    INSERT INTO crawl_runs (started_at, finished_at, topics, found, new_added, errors, strategy)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    startedAt,
    new Date().toISOString(),
    JSON.stringify(TOPICS),
    repoMap.size,
    newAdded,
    errors,
    strategy.name
  );

  const total = db.prepare('SELECT COUNT(*) AS c FROM skills').get().c;
  console.log(
    `[done] strategy=${strategy.name} rateLimited=${rateLimited} checked=${checked} new=${newAdded} updated=${updated} errors=${errors} total=${total}`
  );

  db.close();
}

main().catch((err) => {
  console.error('[fatal]', err);
  try {
    db.close();
  } catch {}
  process.exit(1);
});
