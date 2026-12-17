# MTLEG Pricing Policy v1

## Commercial rule
The 15D Wings platform fee is the greater of USD 600 or 12% of the operator's net charter amount.

`platform_fee = max(600 USD converted at the captured FX rate, operator_net × 0.12)`

The crossover is USD 5,000. At USD 5,000 both branches equal USD 600.

## Invoice calculation
- Operator net: operator's approved amount.
- 15D platform fee: determined by the rule above.
- VAT/tax: configured transaction rate applied to the platform fee only.
- Processing: configured payment-method rate applied to the total customer charge and grossed up so that the processor deduction does not reduce the platform fee.
- Customer total: the smallest cent-denominated amount that covers operator net, platform fee, VAT and processing.

Tax and processing rates are required transaction inputs. The example rates of 7.5% VAT and 2.5% processing are not universal defaults.

## Currency and FX
The USD floor is converted into offer currency using a captured `usdPerCurrencyUnit` rate (USD value of one unit of the offer currency). USD must use exactly 1. The FX rate, currency, policy version and calculation timestamp must be retained with the offer. Do not calculate or issue a non-USD offer without a valid FX snapshot.

## Offer immutability
At offer creation, persist the full calculation snapshot and the policy version. Once issued/accepted, the snapshot must not be recalculated because a later FX, tax or processor configuration changed. Amendments require a new offer version.

## Settlement
The ledger must separately account for customer gross receipt, operator payable, 15D platform revenue, VAT liability, processing cost, refunds and actual operator disbursement. Payment received, payment verified, mission activation and operator payout are separate states.
