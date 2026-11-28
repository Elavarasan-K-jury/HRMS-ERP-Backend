import { grpc, loadProto } from "@jury-hrms/proto";

const compOffProto = loadProto("comp_off");
const COMP_OFF_SERVICE_URL = process.env.COMP_OFF_SERVICE_ADDR || "127.0.0.1:5085";

export const compOffClient = new compOffProto.CompOffService(
  COMP_OFF_SERVICE_URL,
  grpc.credentials.createInsecure()
);
