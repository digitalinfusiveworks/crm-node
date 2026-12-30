# Demo payments, payment providers and usage add-ons

## Demo (fake) payments — crm.keywordsfly.com
Turns on by itself when the app URL in `.env` has a host listed in `DEMO_PAYMENT_HOSTS`
(default `crm.keywordsfly.com`). The URL is read from `APP_URL`, else `PUBLIC_APP_URL`, else `CLIENT_URL`.

```
APP_URL=https://crm.keywordsfly.com     # on that server
DEMO_PAYMENTS=true|false                # optional: force on / off whatever the URL says
DEMO_PAYMENT_HOSTS=crm.keywordsfly.com  # optional: comma list of demo hosts
DEMO_PAYMENT_GATEWAYS=razorpay          # optional: providers usable in demo without keys (default razorpay)
```
- No gateway is called and no Razorpay test keys are needed. Checkout opens a dummy window with
  "Payment successful" / "Payment failed". Success → the normal flow runs (plan / add-on activates,
  GST invoice, ledger). Failure → the failed attempt is recorded and the return page says it failed.
- Monthly plans: auto-pay authorisation is also a success / failure choice; renewals always settle as paid.
- Refunds started from the admin console are simulated too.
- Localhost and production are untouched (real gateways) unless you force it with `DEMO_PAYMENTS=true`.
- `POST /api/billing/demo/complete` exists only while demo mode is on (404 otherwise).

## Payment providers
Razorpay and PayPal are always listed first in the payment step. A provider without keys is greyed out
as "Coming soon"; add `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` (and `PAYPAL_WEBHOOK_ID`) and it becomes
selectable on its own (USD plans). Data: `gatewayChoices` in GET /api/billing/plans, /addons, /payment-methods.

## Usage add-ons (emails, AI credits, storage, WhatsApp)
Admin console → Pricing → **Add-ons**. For each add-on you set, in this order:
1. **Price of 1** email / AI credit / GB / WhatsApp credit, per currency (decimals allowed, e.g. 0.5 or 0.0499).
2. **Quantity ranges with a discount %**, e.g. 1–1,000 → 5 %, 1,000–2,000 → 10 %. The discount applies to the whole
   price of that purchase. A number on a shared edge (1,000) gets the higher range; "To" empty = "and above";
   outside every range there is no discount.
3. **GST tick box**: ticked = 18 % GST is added on top for customers who owe it (India); unticked = sold without GST.
4. The slider range customers get (minimum / maximum / step).

A live table in the card shows what customers will pay (discount and GST included). Nothing is on sale until a
price is set and the add-on is switched on. Price = quantity × price of 1, less the range discount, plus GST if ticked.
Prices saved earlier in the old "per 1,000 / per GB" shape are carried over as the price of one.

Customers pick the amount with a slider or a typed number in Settings → Billing → Add-ons.
- `POST /api/billing/addons/quote { resource, quantity }` prices it on the server.
- `POST /api/billing/addons/orders { resource, quantity, gateway }` starts the order (the old `packCode` still works).
- Emails are credited once and never expire; AI credits, WhatsApp and storage last 1 month.
- Admin API: `GET /api/superadmin/billing/addon-pricing`, `PUT /api/superadmin/billing/addon-pricing/:resource`
  with `{ isActive, gstApplicable, minQty, maxQty, stepQty, unitPrices: { INR, USD }, discounts: [{ fromQty, toQty, percent }] }`.
