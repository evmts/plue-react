; Smithers CI live scheduling safety model. Check with z3 live-selection.smt2.
; Every query tries to produce a counterexample. Labels are arbitrary integers.
; A ready row has all prerequisites settled. Eligibility also accounts for the
; exclusive barrier. A larger score ranks earlier only within this ready set.
(set-logic ALL)
(declare-const n Int)
(declare-const choice Int)
(declare-fun ready (Int) Bool)
(declare-fun exclusive (Int) Bool)
(declare-fun score (Int) Int)
(define-fun candidate ((i Int)) Bool (and (<= 0 i) (< i n) (ready i)))
(define-fun ordinary ((i Int)) Bool (and (candidate i) (not (exclusive i))))
; Inductive result of scanning a finite ready queue. Replace a current
; winner only for a ready ordinary target with strictly greater priority.
(declare-const old Int)
(declare-const next Int)
(define-fun winner () Int
  (ite (and (ordinary next)
             (or (exclusive old) (> (score next) (score old)))) next old))
(assert (candidate old))
(push)
(assert (not (candidate winner)))
(check-sat)
(pop)
(push)
(assert (or (ordinary old) (ordinary next)))
(assert (exclusive winner))
(check-sat)
(pop)
(push)
(assert (ordinary old))
(assert (ordinary next))
(assert (or (< (score winner) (score old)) (< (score winner) (score next))
            (and (= (score old) (score next)) (distinct old winner))))
(check-sat)
(pop)
; Valid terminal rows are HIT=1 and RAN=2. The verdict fold begins with
; the process and summary statuses and adds each distinct terminal row.
(declare-const prefix-ok Bool)
(declare-const status Int)
(declare-const duplicate Bool)
(define-fun pass () Bool (and prefix-ok (not duplicate) (or (= status 1) (= status 2))))
(push)
(assert pass)
(assert (or (not prefix-ok) duplicate (<= status 0) (>= status 3)))
(check-sat)
(pop)
; If the completion set contains every selected root, every prerequisite
; implied by the graph must occur in its transitive, dependency-closed set.
(declare-fun requires (Int Int) Bool)
(declare-fun done (Int) Bool)
(assert (forall ((a Int) (b Int)) (=> (and (done a) (requires a b)) (done b))))
(declare-const dep Int)
(declare-const leaf Int)
(assert (done choice))
(assert (requires choice dep))
(assert (requires dep leaf))
(assert (not (done leaf)))
(check-sat)
