import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const SECRET_API_KEY = process.env.API_SECRET_KEY;

export default async function handler(req, res) { 
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key');
  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=59');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const url = new URL(req.url, `http://${req.headers.host}`);
  const action = url.searchParams.get('action');

  // Helper: Single Source of Truth in Supabase (rpc_get_active_bounties)
  // Computes identical dynamic rewards (50..150) as in-game rpc_events_heartbeat.
  async function fetchActiveBounties() {
    const { data, error } = await supabase.rpc('rpc_get_active_bounties');
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  }

  // GET: Return active bounties + broadcast (used by index.html Live World)
  if (req.method === 'GET' && action === 'get_bounties') {
    try {
      const bounties = await fetchActiveBounties();
      const { data: broadcastData } = await supabase
        .from('broadcasts')
        .select('*')
        .gt('expires_at', Date.now())
        .limit(1)
        .maybeSingle();

      return res.status(200).json({ bounties, broadcast: broadcastData || null });
    } catch (err) {
      return res.status(500).json({ error: 'Supabase error', details: err.message });
    }
  }

  // GET: Fetch live players (active within last 2 minutes)
  if (req.method === 'GET' && action === 'get_live_players') {
    try {
      const { data: players, error } = await supabase
        .from('players')
        .select('*')
        .gt('last_request_time', Date.now() - 120000);
      if (error) throw error;
      return res.status(200).json({ players: players || [] });
    } catch (e) {
      return res.status(500).json({ error: 'Supabase error', details: e.message });
    }
  }

  // GET: Public recent kill feed (uses service key so RLS never hides public kill feed events)
  if (req.method === 'GET' && action === 'get_killfeed') {
    try {
      const { data: kills, error } = await supabase
        .from('kill_feed')
        .select('id, killer_name, victim_name, weapon, is_mod_user, created_at')
        .order('created_at', { ascending: false })
        .limit(50);
      if (error) throw error;
      return res.status(200).json({ kills: kills || [] });
    } catch (e) {
      return res.status(500).json({ error: 'Supabase error', details: e.message });
    }
  }

  // POST Methods (all delegate to Supabase RPCs as single source of truth)
  if (req.method === 'POST') {
    const clientApiKey = req.headers['x-api-key'];
    if (!clientApiKey || clientApiKey.trim() !== SECRET_API_KEY) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }

    const body = req.body || {};

    // POST: Report encounter (Gank Detection) -> Supabase rpc_report_encounter
    if (action === 'encounter') {
      const { reporter_steam_id, reporter_name, host_members } = body;
      if (!reporter_steam_id || !Array.isArray(host_members) || host_members.length < 3) {
        return res.status(400).json({ error: 'Invalid encounter data' });
      }
      try {
        const { data, error } = await supabase.rpc('rpc_report_encounter', {
          p_reporter_steam_id: String(reporter_steam_id),
          p_reporter_name: String(reporter_name || 'Unknown'),
          p_host_members: host_members
        });
        if (error) throw error;
        return res.status(200).json(data);
      } catch (err) {
        return res.status(500).json({ error: 'Supabase error', details: err.message });
      }
    }

    // POST: Report bounty kill -> Supabase rpc_report_bounty_kill
    if (action === 'bounty_kill') {
      const { bounty_id, killer_steam_id, killed_steam_id, weapon_id, contributors, completed, killer_is_mod } = body;
      if (!bounty_id || !killer_steam_id || !killed_steam_id) {
        return res.status(400).json({ error: 'Missing fields' });
      }
      try {
        const { data, error } = await supabase.rpc('rpc_report_bounty_kill', {
          p_bounty_id: String(bounty_id),
          p_killer_steam_id: String(killer_steam_id),
          p_killed_steam_id: String(killed_steam_id),
          p_weapon_id: String(weapon_id || '0'),
          p_contributors: Array.isArray(contributors) ? contributors : null,
          p_completed: Boolean(completed),
          p_killer_is_mod: Boolean(killer_is_mod)
        });
        if (error) throw error;
        return res.status(200).json(data);
      } catch (err) {
        return res.status(500).json({ error: 'Supabase error', details: err.message });
      }
    }

    // Intentionally disabled for optimization
    if (action === 'kill_event') {
      return res.status(200).json({ status: 'killfeed_disabled_for_optimization' });
    }

    // Lightweight read-only heartbeat
    if (action === 'heartbeat') {
      try {
        const bounties = await fetchActiveBounties();
        return res.status(200).json({ bounties, broadcast: null, status: 'heartbeat_ok', slayer_progress: 0 });
      } catch (err) {
        return res.status(500).json({ error: 'Supabase error during heartbeat', details: err.message });
      }
    }
  }

  return res.status(400).json({ error: 'Unknown action' });
}
