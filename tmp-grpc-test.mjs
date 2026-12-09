import 'dotenv/config';
import { loadProto, grpc } from '@jury-hrms/proto';
const P = loadProto('attendance');
const client = new P.AttendanceService(process.env.ATTENDANCE_SERVICE_ADDR || 'localhost:50041', grpc.credentials.createInsecure());
const org='6a69e65fe80f3dd717545124';
client.ListOrganizationAttendanceByMonth({ organization_id: org, month: '2026-11' }, (err, res) => {
  if (err) { console.error('ERR', err.code, err.message); process.exit(1); }
  const statuses = {};
  for (const d of res.days) for (const a of d.attendance) statuses[a.status]=(statuses[a.status]||0)+1;
  console.log('OK days=', res.days.length, 'statuses=', JSON.stringify(statuses));
  process.exit(0);
});
