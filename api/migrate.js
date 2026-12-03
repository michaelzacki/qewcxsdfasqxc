// Legacy Upstash Redis -> Supabase migration endpoint permanently disabled for security.
export default async function handler(req, res) {
  return res.status(410).json({
    error: 'GONE',
    message: 'Legacy Redis migration endpoint has been permanently disabled.'
  });
}
