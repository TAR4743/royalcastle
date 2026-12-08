// SvS配置図メーカーの保存API。Upstash Redis(REST)に保存し、書き込みは合言葉(EDIT_PASSWORD)で守る。
const BASE = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const PASS = process.env.EDIT_PASSWORD || '';
const FIELD = /^(r:r\d{1,2}|a:[a-zA-Z0-9]|n:[a-zA-Z0-9]|f:[cnesw]|t:(chat|notice)|m:(n|castleName|enemyName|showBorder|side|zone))$/;
const ID = /^[a-z0-9]{4,16}$/;

function fail(status, message) { const e = new Error(message); e.status = status; return e; }

async function redis(cmds) {
  if (!BASE || !TOKEN) throw fail(500, 'Redisの接続設定がありません');
  const r = await fetch(BASE.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw fail(502, 'redis ' + r.status);
  const j = await r.json();
  return j.map((x) => { if (x.error) throw fail(502, x.error); return x.result; });
}

function toObj(a) {
  const o = {};
  if (Array.isArray(a)) for (let i = 0; i + 1 < a.length; i += 2) o[a[i]] = a[i + 1];
  else if (a && typeof a === 'object') return a;
  return o;
}

function pairs(set) {
  const out = [];
  if (!set || typeof set !== 'object') return out;
  const keys = Object.keys(set);
  if (keys.length > 220) throw fail(400, 'too many fields');
  for (const k of keys) {
    const v = set[k];
    if (!FIELD.test(k) || typeof v !== 'string' || v.length > (k[0] === 't' ? 2000 : 400)) throw fail(400, 'bad field ' + k);
    out.push(k, v);
  }
  return out;
}

function meta(body, createdAt) {
  return JSON.stringify({
    title: String(body.title || '王城戦').slice(0, 30),
    date: /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : '',
    createdAt,
  });
}

async function existing(id) {
  if (!ID.test(id || '')) throw fail(400, 'bad id');
  const [m] = await redis([['HGET', 'boards', id]]);
  if (m == null) throw fail(404, 'not found');
  try { return typeof m === 'string' ? JSON.parse(m) : m; } catch (e) { return {}; }
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.list) {
        const [h] = await redis([['HGETALL', 'boards']]);
        const o = toObj(h);
        const boards = Object.keys(o).map((id) => {
          let m = o[id];
          try { if (typeof m === 'string') m = JSON.parse(m); } catch (e) { m = {}; }
          return { id, title: m.title || '', date: m.date || '', createdAt: m.createdAt || 0 };
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ boards });
      }
      if (q.tpl) {
        const [h] = await redis([['HGETALL', 'tpls']]);
        const o = toObj(h);
        const tpls = Object.keys(o).map((id) => {
          let m = o[id];
          try { if (typeof m === 'string') m = JSON.parse(m); } catch (e) { m = {}; }
          return { id, name: m.name || '', mode: m.mode === 'notice' ? 'notice' : 'chat', text: m.text || '', createdAt: m.createdAt || 0 };
        }).sort((a, b) => a.createdAt - b.createdAt);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ tpls });
      }
      if (!ID.test(q.id || '')) throw fail(400, 'bad id');
      const key = 'board:' + q.id;
      // 同じURLへのアクセスはVercelのCDNが3秒まとめるので、見ている人数が増えてもRedisの回数は増えにくい
      res.setHeader('Cache-Control', 'public, s-maxage=3');
      if (q.peek) {
        const [v] = await redis([['HGET', key, 'ver']]);
        if (v == null) { res.setHeader('Cache-Control', 'no-store'); throw fail(404, 'not found'); }
        return res.status(200).json({ ver: Number(v) || 0 });
      }
      const [h] = await redis([['HGETALL', key]]);
      const fields = toObj(h);
      if (!Object.keys(fields).length) { res.setHeader('Cache-Control', 'no-store'); throw fail(404, 'not found'); }
      return res.status(200).json({ ver: Number(fields.ver) || 0, fields });
    }

    if (req.method !== 'POST') throw fail(405, 'method');
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
    if (!body || typeof body !== 'object') throw fail(400, 'bad body');
    res.setHeader('Cache-Control', 'no-store');
    if (!PASS) throw fail(500, 'EDIT_PASSWORD が未設定です');
    if (body.password !== PASS) throw fail(401, 'wrong password');

    const now = Date.now();
    const action = body.action;
    if (action === 'check') return res.status(200).json({ ok: true });

    if (action === 'create') {
      const p = pairs(body.set);
      if (!p.length) throw fail(400, 'empty');
      const id = (Math.random().toString(36).slice(2) + 'xxxxxxxx').slice(0, 8);
      await redis([
        ['HSET', 'board:' + id, ...p, 'ver', String(now)],
        ['HSET', 'boards', id, meta(body, now)],
      ]);
      return res.status(200).json({ id, ver: now });
    }

    if (action === 'tplSave') {
      const name = String(body.name || '').slice(0, 30);
      const text = String(body.text || '').slice(0, 2000);
      const mode = body.mode === 'notice' ? 'notice' : 'chat';
      if (!name.trim() || !text.trim()) throw fail(400, 'empty');
      const [len] = await redis([['HLEN', 'tpls']]);
      if (Number(len) >= 50) throw fail(400, 'too many templates');
      const id = (Math.random().toString(36).slice(2) + 'xxxxxxxx').slice(0, 8);
      await redis([['HSET', 'tpls', id, JSON.stringify({ name, mode, text, createdAt: now })]]);
      return res.status(200).json({ id });
    }
    if (action === 'tplDelete') {
      if (!ID.test(body.id || '')) throw fail(400, 'bad id');
      await redis([['HDEL', 'tpls', body.id]]);
      return res.status(200).json({ ok: true });
    }

    const old = await existing(body.id);
    const key = 'board:' + body.id;

    if (action === 'patch') {
      const p = pairs(body.set);
      const del = Array.isArray(body.del) ? body.del.filter((k) => typeof k === 'string' && FIELD.test(k)).slice(0, 80) : [];
      const cmds = [];
      if (p.length) cmds.push(['HSET', key, ...p]);
      if (del.length) cmds.push(['HDEL', key, ...del]);
      cmds.push(['HSET', key, 'ver', String(now)], ['HGETALL', key]);
      const r = await redis(cmds);
      return res.status(200).json({ ver: now, fields: toObj(r[r.length - 1]) });
    }
    if (action === 'replace') {
      const p = pairs(body.set);
      if (!p.length) throw fail(400, 'empty');
      await redis([['DEL', key], ['HSET', key, ...p, 'ver', String(now)]]);
      return res.status(200).json({ ver: now, fields: body.set });
    }
    if (action === 'meta') {
      await redis([['HSET', 'boards', body.id, meta(body, old.createdAt || now)]]);
      return res.status(200).json({ ok: true });
    }
    if (action === 'delete') {
      await redis([['DEL', key], ['HDEL', 'boards', body.id]]);
      return res.status(200).json({ ok: true });
    }
    throw fail(400, 'bad action');
  } catch (e) {
    res.status(e.status || 500).json({ error: String(e.message || e) });
  }
};
