import Activity
import Framing
import Live
import Mcp
import Policy
import Progress
import Recovery
import Reporting
import Retries
import SavedWorker
import Stall
import Summary
import Worker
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
  IO.println ("reporting " ++ toString Reporting.vectors)
  IO.println ("retries " ++ toString Retries.vectors)
  IO.println ("savedworker " ++ toString SavedWorker.vectors)
  IO.println ("stall " ++ toString Stall.vectors)
  IO.println ("summary " ++ toString Summary.vectors)
  IO.println ("worker " ++ toString Worker.vectors)
  IO.println ("worktree " ++ toString Worktree.vectors)
