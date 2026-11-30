// Vercel Serverless Function: Fetch Steam Persona Names & Profile Avatars
// Supports:
//   1) Official Steam Web API (ISteamUser/GetPlayerSummaries/v0002) if STEAM_API_KEY env var is set
//   2) Zero-config Steam Community public XML fallback (https://steamcommunity.com/profiles/<id>/?xml=1)
// Cached on Vercel Edge CDN for 1 hour to stay fast and avoid rate limits.

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

async function fetchViaSteamWebApi(ids, apiKey) {
  const url = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(apiKey)}&steamids=${ids.join(',')}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`Steam Web API HTTP ${resp.status}`);
    const data = await resp.json();
    const players = data?.response?.players || [];
    const profiles = {};
    for (const p of players) {
      if (!p.steamid) continue;
      profiles[String(p.steamid)] = {
        persona_name: p.personaname || '',
        avatar: p.avatar || '',
        avatar_medium: p.avatarmedium || p.avatar || '',
        profile_url: p.profileurl || `https://steamcommunity.com/profiles/${p.steamid}`
      };
    }
    return profiles;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOneXmlProfile(steamId) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const resp = await fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ERVS-Tracker/1.3)' }
    });
    if (!resp.ok) return null;
    const xml = await resp.text();
    const personaName = extractXmlTag(xml, 'steamID');
    const avatarIcon = extractXmlTag(xml, 'avatarIcon');
    const avatarMedium = extractXmlTag(xml, 'avatarMedium') || avatarIcon;
    if (!personaName && !avatarMedium) return null;
    return {
      persona_name: personaName,
      avatar: avatarIcon || avatarMedium,
      avatar_medium: avatarMedium || avatarIcon,
      profile_url: `https://steamcommunity.com/profiles/${steamId}`
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchViaCommunityXml(ids) {
  const profiles = {};
  const CONCURRENCY = 8;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const batch = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (sid) => [sid, await fetchOneXmlProfile(sid)]));
    for (const [sid, prof] of results) {
      if (prof) profiles[sid] = prof;
    }
  }
  return profiles;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const rawIds = (url.searchParams.get('ids') || '').trim();
    if (!rawIds) return res.status(200).json({ source: 'none', profiles: {} });

    // Strict SteamID64 validation (17-digit numeric IDs), deduplicated, max 100 per request
    const ids = [...new Set(
      rawIds
        .split(',')
        .map(s => s.trim())
        .filter(s => /^\d{15,20}$/.test(s))
    )].slice(0, 100);

    if (ids.length === 0) {
      return res.status(200).json({ source: 'none', profiles: {} });
    }

    const apiKey = (process.env.STEAM_API_KEY || '').trim();
    let profiles = {};
    let source = 'community_xml';

    if (apiKey) {
      try {
        profiles = await fetchViaSteamWebApi(ids, apiKey);
        source = 'web_api';
      } catch {
        // Fallback to Community XML if Web API fails
        profiles = await fetchViaCommunityXml(ids);
        source = 'community_xml_fallback';
      }
    } else {
      profiles = await fetchViaCommunityXml(ids);
    }

    return res.status(200).json({ source, profiles });
  } catch (err) {
    return res.status(500).json({ error: 'Steam profile fetch failed', details: err.message });
  }
}
