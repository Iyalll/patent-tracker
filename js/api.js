import { createSupabaseBackend } from './backend-supabase.js?v=6';
import { createDemoBackend } from './backend-demo.js?v=6';

const cfg = window.APP_CONFIG;
const forceDemo = new URLSearchParams(location.search).get('demo') === '1';

export const api = !forceDemo && cfg.SUPABASE_URL && cfg.SUPABASE_KEY
  ? createSupabaseBackend(cfg)
  : createDemoBackend(cfg);
