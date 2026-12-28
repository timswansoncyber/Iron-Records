// Iron Record -> Notion relay (Cloudflare Worker).
// Browsers cannot call the Notion API directly, and the Notion token must not be
// published with the site, so the app posts sessions here and this forwards them.
//
// Settings (Worker -> Settings -> Variables and Secrets):
//   NOTION_TOKEN    secret  Notion integration token
//   SYNC_KEY        secret  a long password you make up; the app asks for it once
//   DATA_SOURCE_ID  text    ID of the Workouts data source

const ALLOWED_ORIGIN = 'https://timswansoncyber.github.io';
const NOTION_VERSION = '2025-09-03';
const MAX_ITEMS = 10; // keeps each request under Cloudflare's free-plan subrequest limit

const CORS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(status, body) {
  return Response.json(body, { status, headers: CORS });
}

async function sameKey(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc.encode(v))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

async function notion(env, method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.notion.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.NOTION_TOKEN}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 2) {
      const wait = Math.min(Number(res.headers.get('Retry-After')) || 1, 5);
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Notion: ${data.message || res.status}`);
    return data;
  }
}

// Notion limits one text object to 2000 characters
function richText(value) {
  const chunks = [];
  for (let i = 0; i < value.length; i += 2000) {
    chunks.push({ type: 'text', text: { content: value.slice(i, i + 2000) } });
  }
  return chunks.slice(0, 100);
}

function toProperties(s) {
  return {
    'Name': { title: richText(String(s.name)) },
    'Date': { date: s.date ? { start: s.date } : null },
    'Workout': { select: { name: String(s.workout) } },
    'Log': { rich_text: richText(String(s.log)) },
    'Exercises': { number: Number(s.exercises) },
    'Sets': { number: Number(s.sets) },
    'Session ID': { rich_text: richText(String(s.id)) },
  };
}

async function findPage(env, id) {
  const found = await notion(env, 'POST', `data_sources/${env.DATA_SOURCE_ID}/query`, {
    filter: { property: 'Session ID', rich_text: { equals: String(id) } },
    page_size: 1,
  });
  return found.results[0] || null;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return reply(405, { error: 'Use POST' });
    if (!env.NOTION_TOKEN || !env.SYNC_KEY || !env.DATA_SOURCE_ID) {
      return reply(500, { error: 'The Worker is missing NOTION_TOKEN, SYNC_KEY or DATA_SOURCE_ID' });
    }
    const key = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    if (!(await sameKey(key, env.SYNC_KEY))) return reply(401, { error: 'Wrong sync key' });

    let upserts, deletes;
    try {
      ({ upserts = [], deletes = [] } = await request.json());
    } catch (err) {
      return reply(400, { error: 'Invalid JSON' });
    }
    if (!Array.isArray(upserts) || !Array.isArray(deletes) || upserts.length + deletes.length > MAX_ITEMS) {
      return reply(400, { error: `Send at most ${MAX_ITEMS} sessions at a time` });
    }

    try {
      for (const session of upserts) {
        const page = await findPage(env, session.id);
        const properties = toProperties(session);
        if (page) await notion(env, 'PATCH', `pages/${page.id}`, { properties });
        else await notion(env, 'POST', 'pages', {
          parent: { type: 'data_source_id', data_source_id: env.DATA_SOURCE_ID },
          properties,
        });
      }
      for (const id of deletes) {
        const page = await findPage(env, id);
        if (page) await notion(env, 'PATCH', `pages/${page.id}`, { archived: true });
      }
    } catch (err) {
      return reply(502, { error: err.message });
    }
    return reply(200, { ok: true });
  },
};
