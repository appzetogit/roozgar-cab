# Driver passes: daily, weekly and monthly plans (Flutter driver app)

Admin can now sell a pass for 1 day, 7 days (weekly), 30 days (monthly) or any number of days (1 to 366), per vehicle class (bike, auto, car).
Nothing is removed: a driver who only has a daily plan sees exactly what they saw before. Every change below is **additive**, so an old app keeps working;
it just shows plans in one flat list.

## 1. What changed on the server
- Before, the server showed a driver **only the dearest plan** when the admin rule was "charge the dearest plan" (the default). Adding a weekly or monthly plan
  would have hidden the daily one. Now the rule is applied **per length**: a car driver is offered the daily, the weekly and the monthly plan together.
- Each plan now says how long it lasts and when it would end if bought now.
- Admin creates plans in **Settings > Business > Driver Subscription > Plans** (Length: Daily / Weekly / Monthly / Custom).
- Plans are shown shortest first, then cheapest first.

## 2. `GET /api/v1/drivers/subscription` (driver token)
Same response as before, plus 3 fields on every item of `plans`:

```json
{
  "success": true,
  "data": {
    "enabled": true,
    "required": false,
    "status": "expired",
    "expiresAt": null,
    "currentCycle": { "startsAt": "2026-12-10T00:30:00.000Z", "expiresAt": "2026-12-11T00:30:00.000Z" },
    "paymentMethods": ["wallet", "gateway"],
    "onExpiry": "commission",
    "subscription": null,
    "plans": [
      { "id": "6ad9...", "name": "Car Day Pass",     "amount": 49,  "durationDays": 1,  "period": "daily",   "validUntil": "2026-12-11T00:30:00.000Z", "vehicleClasses": ["car"], "description": "...", "howItWorks": "..." },
      { "id": "6ad9...", "name": "Car Weekly Pass",  "amount": 299, "durationDays": 7,  "period": "weekly",  "validUntil": "2026-12-17T00:30:00.000Z", "vehicleClasses": ["car"], "description": "...", "howItWorks": "..." },
      { "id": "6ad9...", "name": "Car Monthly Pass", "amount": 999, "durationDays": 30, "period": "monthly", "validUntil": "2027-01-09T00:30:00.000Z", "vehicleClasses": ["car"], "description": "...", "howItWorks": "..." }
    ]
  }
}
```

| Field | Meaning |
|---|---|
| `durationDays` | How many days the plan covers (1, 7, 30, or the admin's custom number) |
| `period` | `daily`, `weekly`, `monthly` or `custom` (any other length). Use it to group or label |
| `validUntil` | When the pass would end if bought now. Show "Valid until 17 Dec, 6:00 AM" before the driver pays |

Show the screen only when `enabled` is true. `required` true means the driver must hold a pass to get rides; false means a pass is optional.
If `plans` is empty there is nothing to buy; show "No plans available".

## 3. What to build
1. **Plan list**: group by `period` (tabs or sections: Daily, Weekly, Monthly; put `custom` under "Other"). Each card: name, price, "N days", "Valid until `validUntil`".
   Optional: show the saving, for example weekly price compared with `7 x` the daily price.
2. **Buy**: `POST /api/v1/drivers/subscription/purchase` with `{ "planId": "<id>", "paymentMethod": "wallet" }` (or `"razorpay"` through the order and verify calls below).
   Always send the `planId` of the card the driver tapped. Do not rely on the server picking one.
3. **Active pass card**: use `subscription` (`planName`, `startsAt`, `expiresAt`) as before. A weekly or monthly pass simply has a later `expiresAt`.
4. **One pass at a time**: while a pass is active, buying again returns **HTTP 409** ("A subscription is already active ..."). Disable the Buy buttons when `status == "active"`
   and show the end time; offer renewal after `expiresAt`.
5. **History**: `GET /api/v1/drivers/subscription/history` is unchanged (each row has `planName`, `amount`, `startsAt`, `expiresAt`).

## 4. Payment
- Wallet: `POST /drivers/subscription/purchase`. HTTP 400 "Not enough wallet balance for this subscription": send the driver to top up the wallet.
- Online: `POST /drivers/subscription/razorpay/order` with `{ "planId" }`, open Razorpay with the returned order, then `POST /drivers/subscription/razorpay/verify`.
  The response carries the fresh `status`, so refresh the screen from it.
- The price is whatever the plan costs for its **whole length**. A weekly plan of 299 is charged once, not per day.

## 5. When a pass is valid
A pass runs from the current cycle start to the cycle hour (admin setting "Day starts at", 6:00 AM by default) after its last day, whatever time it was bought.
A daily pass bought at noon ends at 6:00 AM next day; a weekly pass bought at noon ends at 6:00 AM six days after that. `validUntil` is exactly this, so the app should
show the server's value and never compute its own.

## 6. Messages and push that changed wording
- Go-online block: "Buy a pass to go online and get rides." (was "Buy today's pass ...") when passes are on; "Add money to your wallet to go online and get rides." when passes are off.
- Push `Your subscription has ended`: body is now "Buy a pass to keep receiving ride requests." (no longer says "Daily"). Same type, same data.
- Wallet history line: "Subscription purchased - <plan name>".

## 7. Joining bonus
The one-time joining bonus still buys whole days of the **daily** plan only (never a weekly or monthly one).

## 8. Test checklist
1. Admin adds a weekly and a monthly plan for car. A car driver sees three plans, shortest first, each with its own `validUntil`.
2. Buy the weekly plan from the wallet: wallet drops by the full plan price, `status` becomes `active`, `expiresAt` equals that plan's `validUntil`.
3. Try to buy another plan while active: 409, Buy buttons disabled.
4. A bike driver sees only bike plans. A driver with a bike and a car sees the car price for each length.
5. Admin turns the mode off (Settings > Business > Driver Subscription): `enabled` is false; hide the whole subscription UI.
