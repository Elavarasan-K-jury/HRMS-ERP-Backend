import { loadProto, grpc } from '@jury-hrms/proto';
import dotenv from 'dotenv';
dotenv.config();

const PenalizationPolicyProto = loadProto('penalization_policy');
const ATTENDANCE_SERVICE_ADDR = process.env.ATTENDANCE_SERVICE_ADDR || 'localhost:50062';

export const penalizationPolicyClient = new PenalizationPolicyProto.PenalizationPolicyService(
  ATTENDANCE_SERVICE_ADDR,
  grpc.credentials.createInsecure()
);
