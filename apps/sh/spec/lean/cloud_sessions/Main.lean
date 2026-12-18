import SessionLifecycle
import HostedFencing

/-- One JSON array per model. The order within each table is part of its differential test contract. -/
def main : IO Unit := do
  IO.println ("sessionlifecycle " ++ toString SessionLifecycle.vectors)
  IO.println ("hostedfencing " ++ toString HostedFencing.vectors)
