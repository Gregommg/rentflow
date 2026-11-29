# RentFlow by OnyxTech

Rent, tenants and maintenance for landlords and property managers in Kenya. One application: a web app that works on phones and computers (installable like an app), and a server with its own database.

## What it does

**For the landlord or agency (administrator, manager, agent, accountant)**
- Owners, properties (with owner shares that must total 100%), buildings, units. Each unit has a *payment account number* that tenants type when paying the paybill.
- Tenants with consent recording (Data Protection Act, 2019), screening status, references. ID numbers, KRA PINs and bank details are stored **encrypted** and shown only when a manager asks; every look is logged.
- Leases: draft, submitted, approved by *another person*; one active lease per unit; deposit; yearly rent increases (percent or fixed); notice period; late-fee rules; regular charges (service charge, garbage...). Renewals. Ending a lease. Alerts for leases ending and rent increases coming up (with the "notice by" date).
- Rent invoices for each month (part-month rent when a lease starts or ends mid-month, yearly increases, regular charges), safe to run twice. Late fees only where the lease allows, once per invoice, never on disputed invoices. Water/electricity billed from meter readings. One-off invoices. Disputes. Cancelling invoices.
- Payments: record cash/bank/M-Pesa (the same transaction code can't be entered twice), applied to the oldest unpaid invoice (or the one you choose), tenant credit used automatically on the next invoice, receipts, voiding. Bank/M-Pesa statement import with automatic matching by unit account number; unmatched money waits to be assigned. Refunds that need a second person.
- **M-Pesa straight into the landlord's own paybill or till** (RentFlow never holds money): a payment prompt on the tenant's phone (STK push) and paybill payments typed in by tenants, matched by account number. Each landlord enters their own Daraja keys (stored encrypted).
- Overdue rent by age band, promises to pay (kept/broken), reminders by email, SMS and WhatsApp link, automatic daily reminders (each sent once), escalation to a manager after N days.
- Maintenance: requests from tenants or staff, priorities with reply/fix deadlines, assignment, internal notes, contractor jobs with quotes, an owner-approval limit (quotes above it need the owner or the administrator), completion with cost charged to the landlord (becomes an expense) or the tenant (becomes an invoice), tenant confirmation, overdue tracking by who held the request.
- Inspections (move-in / move-out / routine) with condition checklists, comparison, tenant acknowledgement, photos. **Move-out deposit settlement**: deposit against what is owed and damage, refund of the rest (needs approval), done once.
- Owner statements (collections, their share of expenses, management fee, net, payouts, yearly return), expenses, dashboard, rent roll, CSV downloads (spreadsheet-safe).
- Notices to everyone / a property / a unit / a tenant (email, SMS, in-app); for rent increases it checks the notice period in each lease. Messages between staff and tenants. Files (PDF/JPG/PNG/WebP, checked by content, 10 MB) stored on **Cloudinary** as private files and shared only with the roles you choose.
- Privacy: tenants can ask to see, correct or erase their data; download a tenant's data; erase personal details (money records stay without a name).
- Team: invitations by email (link shown if email fails), staff limited to chosen properties, temporary passwords, reset links, two-step sign-in (authenticator app + recovery codes), activity log.
- Subscriptions by units/owners (14-day trial, grace period, then read-only), M-Pesa payment of the subscription, a platform console for you (the company) to see all accounts and record payments. **Prices are placeholders: change them.**
- Demo workspace with labelled sample data.

**Portals**: tenants (balance, pay by M-Pesa, invoices, receipts, statement, repair requests with photos, messages, notices, privacy requests); owners (overview, statements, approve large repair quotes); contractors (their jobs, quotes, photos).

## What it does NOT do (so you are not surprised)
- It is **not** connected to KRA eTIMS and does not issue tax invoices. Receipts and invoices are not tax documents. Take advice on your tax obligations.
- No e-signatures for leases (upload the signed PDF). No bulk import of units/tenants (only payment statements can be imported). No automatic bank feeds. WhatsApp is a link you open on your phone, not automatic sending. No push notifications: the bell inside the app plus email/SMS.
- The rent-increase notice check uses the notice period written in each lease. It is a safeguard, **not legal advice**. Have your lease template and eviction/increase process checked by a lawyer.

## Run it on your computer
You need Node.js 20 or newer and a PostgreSQL database (install PostgreSQL, or create a free one at neon.tech).
1. In the `server` folder copy `../.env.example` to `.env` and fill in at least `DATABASE_URL`, `JWT_SECRET`, `ENCRYPTION_KEY`, `MPESA_CALLBACK_SECRET`, and `APP_URL=http://localhost:4000`.
2. From this folder (the one containing this README): `npm run build` (installs everything and builds the web app and the server, takes a few minutes the first time).
3. `npm start`, then open http://localhost:4000 and register. The database tables are created automatically.
4. To create *your* platform-administrator login (sees all accounts, edits plan prices): `npm run platform-admin -- you@yourcompany.com "a-long-password"` (run from this folder, with the same `.env`).
5. For development with auto-reload: `cd server && npm run dev` and, in another terminal, `cd web && npm run dev` (the web app then runs on port 5173 and talks to the server on 4000).

## Put it online (Render + Neon, low cost)
1. **Database**: create a project at neon.tech and copy the connection string into `DATABASE_URL`. (Do not use Render's free PostgreSQL: it is deleted after 30 days.)
2. **Code**: put this folder in a private GitHub repository.
3. **Server**: on render.com create a *Web Service* from the repository. Root directory: leave empty. Build command: `npm run build`. Start command: `npm start`. Health check path: `/api/health`. Add every variable from `.env.example` under *Environment*. Set `APP_URL` to the address Render gives you (https). Add your own domain later and change `APP_URL` to it.
4. **Email**: Render's free tier blocks normal SMTP. Create a free Brevo (or Resend) account, verify your sender address, put the API key in `BREVO_API_KEY` and set `EMAIL_FROM`. Then in the app: Settings > System > **Send me a test email**.
5. **Files on Cloudinary**: create a free account at cloudinary.com. On its dashboard open *Go to API Keys* and copy the **API environment variable**, which looks like `cloudinary://123456789:abcDEF...@your-cloud-name`. In Render add it as the variable `CLOUDINARY_URL` (or use the three variables `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`) and redeploy. Then sign in as administrator and press **Settings > System > Test file storage**: it saves a small file, reads it back and deletes it, and tells you plainly if anything is wrong. Files are uploaded as *private* (authenticated) files: nobody can open one from its address alone. RentFlow first checks the person is allowed to see it, then fetches it from Cloudinary and hands it over. Without Cloudinary, files go to the server's own disk, which Render's free tier wipes on every restart (Settings > System warns you). If PDFs refuse to open, check your Cloudinary account's *Settings > Security* for any restriction on delivering PDF files, and check Cloudinary's current free-plan limits for storage and bandwidth.
6. **Staying awake**: Render's free web service sleeps after 15 minutes and wakes slowly, which makes tenants' M-Pesa confirmations unreliable. For real customers use a paid instance, or at least ping `https://YOUR-ADDRESS/api/health` every 10 minutes (for example with cron-job.org). The daily jobs (invoices, reminders, late fees, overdue checks) only run while the server is awake, so a sleeping server means no automatic reminders.
7. Create your platform administrator (step 4 above, using Render's *Shell*, or run it locally against the same `DATABASE_URL`).
8. When you are ready for customers only, set `ALLOW_REGISTRATION=false` and create accounts yourself, or leave it on.

## On phones and small screens
- The page fits the phone's width. On a small screen the top menu bar is hidden; a round **menu button floats on the left** of the screen. Tap it and the menu drops up as a list; tap a page to go there (it closes), or tap outside / press Escape to close it. On a computer the normal menu bar shows.
- **Stay signed in**: after you sign in once on a device, RentFlow keeps you signed in (up to 180 days since you last used it, renewed every time you use it) and opens straight to your page. You are only asked for your password again if you press **Sign out**, change your password, an administrator removes your access, or you clear the browser's data. Having no internet never signs you out: you see "Can't reach RentFlow" and a *Try again* button. (An app installed on an iPhone's home screen is separate from Safari, so sign in once inside it.)
- **Install as an app**: a small popup offers *Install app* (Android/Chrome/Edge, one tap), or shows the steps for iPhone (Share, then *Add to Home Screen*). It does not appear if the app is already installed, and "Not now" hides it for a week. There is also an *Install app* button in the top bar and on the Account page.

## First steps for a new landlord (in the app)
Settings > Business (name, address, phone, privacy notice) · Properties > Owners · Properties · Units · Tenants · Leases (draft > submit > approve) · Rent > *Create invoices* for the month · Payments. Then Settings > M-Pesa and Settings > Automation when you are ready.

## Setting up M-Pesa (each landlord, in Settings > M-Pesa)
1. Create a Daraja app at developer.safaricom.co.ke (sandbox first). It gives the consumer key and secret, and a test shortcode and passkey.
2. Enter them under Settings > M-Pesa (environment *Sandbox*), press **Test connection to Safaricom**. This only proves the key and secret are accepted.
3. For paybill: press **Register paybill payment addresses** (needs a public https `APP_URL`; Safaricom may refuse addresses containing "mpesa" or "safaricom" in the domain).
4. Send yourself a prompt from Payments > *Send M-Pesa prompt*. When the payment shows up with a receipt, it works. Only then switch the environment to *Production* with the real paybill/till and the production keys. Safaricom must approve your production app ("go live") first.
5. Buy Goods tills need both the store number and the till number.

## Tests (what was actually verified)
From this folder, after `npm run build`: `npm test` runs 33 automated tests against a real PostgreSQL (started automatically; **do not run as root**). They cover: sign-in, sessions and MFA; the seven roles and property scoping; encrypted fields; leases and approvals; invoice maths (part months, increases, late fees); payment allocation, credit, duplicates, voids, deposit settlement; refunds; maintenance, quotes and owner approval; reminders sent once; M-Pesa prompts, callbacks, replays, wrong secrets and paybill matching (against a simulated Safaricom); owner statement maths; documents and who can see them; notices; data-protection requests; daily jobs; plan limits; and **the real screens** (loaded in a simulated browser against the real server) for staff, tenant, owner and contractor, including staying signed in after reopening, offline behaviour, the floating phone menu and the install popup; and Cloudinary address signing and the upload/read/delete logic (against a stand-in).
`cd server && npm run smoke` (after `npm run build`) starts the *built* server and checks it boots, serves the web app, and that the platform-admin command works.

## NOT verified (you must check these yourself)
- **Real M-Pesa**: tested only against a simulation of Safaricom's replies. Do the sandbox steps above.
- **Cloudinary with your real account**: the logic is tested against a stand-in and the signed addresses are generated by Cloudinary's own library, but I could not reach Cloudinary from here. Press *Test file storage* after setting `CLOUDINARY_URL`.
- **Real email and SMS delivery** (Brevo/Resend/SMTP/Africa's Talking): the code is tested against stand-ins. Use the *Send me a test email* button.
- **Deployment on Render/Neon.**
- **Look and feel on real phones and browsers**: the phone layout, the floating menu's position, and the install popup are tested only in a simulated browser (the menu logic and the style rules are checked, not the pixels). Open it on your own phone, try the menu, install it, close it and reopen it, and tell me what looks wrong.
- **Legal and tax suitability** for your situation.

## Security notes
Passwords are hashed (bcrypt). Sessions: 15-minute access token plus a 180-day httpOnly cookie. Every request is authorised on the server by role and property. Rate limits on sign-in. Security headers. Uploaded files are checked by content, served as downloads, and only to people allowed to see them. Safaricom callbacks are protected by a long random secret in the address plus matching amounts and one-time receipt codes. Back up your database (Neon keeps history on paid plans; export regularly) and keep `ENCRYPTION_KEY` safe: without it, encrypted details cannot be read.
