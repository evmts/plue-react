import RemoteCircuit
import OperationGroup

/-- One JSON array per model. The order within each table is part of its differential test contract. -/
def main : IO Unit := do
  IO.println ("remotecircuit " ++ toString RemoteCircuit.vectors)
  IO.println ("operationgroup " ++ toString OperationGroup.vectors)
