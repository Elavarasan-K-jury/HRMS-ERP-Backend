import { loadProto, grpc } from '@jury-hrms/proto';
import dotenv from 'dotenv';
dotenv.config();

const TimeTrackingPolicyProto = loadProto('time_tracking_policy');

const ATTENDANCE_SERVICE_ADDR =
  process.env.ATTENDANCE_SERVICE_ADDR || 'localhost:50062';

// Phase 1: Time Tracking Policy foundation RPCs are served by the existing
// attendance-service (same address/port, second gRPC service definition).
export const timeTrackingPolicyClient = new TimeTrackingPolicyProto.TimeTrackingPolicyService(
  ATTENDANCE_SERVICE_ADDR,
  grpc.credentials.createInsecure()
);
