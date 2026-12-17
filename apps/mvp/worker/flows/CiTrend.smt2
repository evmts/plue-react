; Run z3 CiTrend.smt2. Both counterexample searches must be unsat.
; The seven successful baseline values are represented by their median b.
(set-logic QF_LIA)
(declare-const b Int)
(declare-const x Int)
(declare-const y Int)
(declare-const z Int)
(assert (and (>= b 0) (>= x 0) (>= y 0) (>= z 0)))
(define-fun lo ((a Int) (c Int)) Int (ite (< a c) a c))
(define-fun hi ((a Int) (c Int)) Int (ite (> a c) a c))
(define-fun median () Int (hi (lo x y) (lo (hi x y) z)))
(define-fun slow ((n Int)) Bool (and (>= n (+ b 30)) (>= (* 2 n) (* 3 b))))
(define-fun vote ((n Int)) Int (ite (slow n) 1 0))
(push)
; Can the median disagree with a two-out-of-three vote at either threshold?
(assert (distinct (slow median) (>= (+ (vote x) (vote y) (vote z)) 2)))
(check-sat)
(pop)
; Can raising the baseline convert a quiet sample into a slowdown?
(declare-const higher Int)
(assert (and (>= higher b) (not (slow median))
             (>= median (+ higher 30)) (>= (* 2 median) (* 3 higher))))
(check-sat)
