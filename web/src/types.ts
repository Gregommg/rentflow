export type Role = 'admin' | 'manager' | 'agent' | 'accountant' | 'owner' | 'tenant' | 'contractor'
export type Me = { id: string; name: string; email: string; role: Role; is_platform: boolean; must_change_password: boolean; mfa_enabled: boolean; mpesa_ready: boolean; unread: number; tenant_id: string | null; owner_id: string | null; contractor_id: string | null
  properties: { id: string; name: string }[]; restricted: boolean; sub: { state: string; plan: string; periodEnd: string; account: string; demo: boolean } }
export const isMgr = (r: Role) => r === 'admin' || r === 'manager'
export const canBuild = (r: Role) => r === 'admin' || r === 'manager' || r === 'agent'
export const canMoney = (r: Role) => r === 'admin' || r === 'manager' || r === 'accountant'
export const isStaff = (r: Role) => ['admin', 'manager', 'agent', 'accountant'].includes(r)
