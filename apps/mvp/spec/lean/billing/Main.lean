import Pricing
import BillingLedger

/-- One JSON array per model. The order within each table is part of its differential test contract. -/
def main : IO Unit := do
  IO.println ("pricing " ++ toString Pricing.vectors)
  IO.println ("billingledger " ++ toString BillingLedger.vectors)
