/** @jsxImportSource react */
/** The page the long-content probes load: shared primitives holding names that have no place to break. */
import { createRoot } from "react-dom/client";
import { NeedsYouCard } from "../../src/agent-status/NeedsYouCard";
import { Alert, AlertDescription } from "../../src/alert";
import { Button } from "../../src/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "../../src/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../src/dialog";
import { EmptyState } from "../../src/empty-state";
import { RunDetails } from "../../src/run-page/RunDetails";
import { RunList } from "../../src/run-page/RunList";
import { SectionHeader } from "../../src/section-header";
import { SegmentedControl } from "../../src/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../src/select";
import { SmithersUiStyles } from "../../src/styles";
import { PageBody } from "../../src/page-header";
import { OutlineView } from "../../src/vault/OutlineView";

const NAME = "smithersai/repository_with_an_exceptionally_long_name_that_has_no_place_to_break_anywhere_at_all";
const NOW = 1_800_000_000_000;
const noop = () => {};
const step = { startedAtMs: NOW - 9_000, endedAtMs: NOW, logs: 0 };

function Host() {
  return (
    <>
      <SmithersUiStyles withTheme />
      <PageBody>
        <Card>
          <CardHeader><CardTitle>{NAME}</CardTitle><CardAction><Button size="sm">Edit</Button></CardAction></CardHeader>
          <CardDescription>{NAME}</CardDescription>
        </Card>
        <SectionHeader title={NAME} actions={<Button size="sm">Open</Button>} />
        <Alert variant="destructive"><AlertDescription>{NAME}</AlertDescription></Alert>
        <EmptyState title="No projects" description={NAME} />
        <OutlineView markdown={`# One\n## ${NAME}`} onHeadingClick={noop} />
        <Select defaultValue="long">
          <SelectTrigger aria-label="Model"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="long">{NAME}</SelectItem></SelectContent>
        </Select>
        <SegmentedControl
          aria-label="Scope"
          value="all"
          onValueChange={noop}
          options={["all", "mine", "archived conversations", "shared with me"].map((value) => ({ value, label: value }))}
        />
        <NeedsYouCard kind="question" prompt="Which branch?" options={["main", NAME]} value="" onValueChange={noop} onAnswer={noop} />
        <RunList
          now={NOW}
          runs={[{ id: "1", flow: "checks", state: "failed", startedAtMs: NOW - 9_000, finishedAtMs: NOW, href: "#run", toggleHref: "#toggle", expanded: true }]}
          renderDetails={() => (
            <RunDetails
              now={NOW}
              jobs={[{
                id: "job", label: "build", state: "failed", href: null,
                steps: [{ ...step, id: "ok", label: "checkout", state: "completed" }, { ...step, id: "bad", label: NAME, state: "failed" }],
              }]}
            />
          )}
        />
      </PageBody>
      <Dialog open={location.search === "?dialog"}>
        <DialogContent>
          <DialogHeader><DialogTitle>{NAME}</DialogTitle><DialogDescription>{NAME}</DialogDescription></DialogHeader>
          <DialogFooter><Button>Save</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

createRoot(document.getElementById("app")!).render(<Host />);
