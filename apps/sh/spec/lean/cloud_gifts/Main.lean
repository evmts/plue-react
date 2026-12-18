import Cost
import CloudGifts

/-- One JSON array per model. The order within each table is part of its differential test contract. -/
def main : IO Unit := do
  IO.println ("cost " ++ toString Cost.vectors)
  IO.println ("cloudgifts " ++ toString CloudGifts.vectors)
