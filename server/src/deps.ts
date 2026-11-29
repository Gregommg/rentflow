import type { Mailer } from './mail.js'
import type { Mpesa } from './mpesa.js'
import type { Sms } from './sms.js'
import type { Storage } from './storage.js'
export type Deps = { mailer: Mailer; mpesa: Mpesa; sms: Sms; storage: Storage }
