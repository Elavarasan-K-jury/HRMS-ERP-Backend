import { createRequire } from 'module';
const require = createRequire('/Users/js0244-tanuja/Documents/hrms-erp/hrms-backend/package.json');
const { signAccessToken } = require('/Users/js0244-tanuja/Documents/hrms-erp/hrms-backend/packages/auth/jwt.js');
const org='6a69e65fe80f3dd717545124', admin='6a991d0568008ebaa8dc3880';
const t=await signAccessToken({sub:admin,email:'admin@example.com',scope:'admin'});
const H={Authorization:`Bearer ${t}`,'x-org-id':org,'Content-Type':'application/json'};
const base='http://127.0.0.1:50050';
const emp='6a69f2b08108fd9fa316e2f7';
// recompute via gRPC gateway? try POST to attendance recompute endpoint if exists
// fallback: call GET /attendance for month (which recomputes in list) - but doesn't persist except recompute endpoint
// try recompute endpoint
const r = await fetch(`${base}/attendance/recompute`, {method:'POST', headers:H, body: JSON.stringify({ employee_id: emp, date: '2026-12-09' })});
console.log('recompute', r.status, (await r.text()).slice(0,300));
