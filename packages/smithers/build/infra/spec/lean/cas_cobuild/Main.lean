import CasStore
import CobuildLease

/-- One JSON array per model. The order within each table is part of its differential test contract. -/
def main : IO Unit := do
  IO.println ("casstore " ++ toString CasStore.vectors)
  IO.println ("cobuildlease " ++ toString CobuildLease.vectors)
