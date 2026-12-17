import Activity
import Framing
import Live
import Mcp
import Policy
import Progress
import Recovery
import Retries
import Stall
import Worktree

/-- One JSON array per model. The order within each table is part of its test contract. -/
def main : IO Unit := do
  IO.println ("activity " ++ toString Activity.vectors)
  IO.println ("framing " ++ toString Framing.vectors)
  IO.println ("live " ++ toString Live.vectors)
  IO.println ("mcp " ++ toString Mcp.vectors)
  IO.println ("policy " ++ toString Policy.vectors)
  IO.println ("progress " ++ toString Progress.vectors)
  IO.println ("recovery " ++ toString Recovery.vectors)
  IO.println ("retries " ++ toString Retries.vectors)
  IO.println ("stall " ++ toString Stall.vectors)
  IO.println ("worktree " ++ toString Worktree.vectors)
