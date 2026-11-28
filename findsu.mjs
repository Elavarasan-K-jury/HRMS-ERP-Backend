import dotenv from 'dotenv';
dotenv.config({ path: '/Users/js0244-tanuja/Documents/hrms-erp/hrms-backend/.env' });
const { PrismaClient } = await import('@prisma/client');
const p = new PrismaClient();
const admins = await p.admins.findMany({ where: { isSuperAdmin: true, deletedAt: null } });
console.log(JSON.stringify(admins.map(a=>({id:a.id,email:a.email})),null,2));
await p.$disconnect();
