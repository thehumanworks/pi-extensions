----------------------------- MODULE Completion -----------------------------
EXTENDS Naturals

\* One submission. The host may start a new instance only after settlement.
CONSTANT Budget
VARIABLES phase, left, local, available, gate, checked, sent, answers
vars == <<phase, left, local, available, gate, checked, sent, answers>>

Providers == {"luna", "gemini", "jev"}
Choose(s) == IF "luna" \in s THEN "luna"
             ELSE IF "gemini" \in s THEN "gemini"
             ELSE IF "jev" \in s THEN "jev" ELSE "self"

\* The synchronous reservation must precede any asynchronous classifier call.
Gates == {"open","pending","spent"}
\* The runtime conformance check covers every integral percentage, including ties.
Verdict(p) == IF p >= 85 THEN "continue" ELSE IF p <= 15 THEN "stop" ELSE "self"
Gate(g, e) == CASE g = "open" /\ e = "claim" -> "pending"
                [] g = "pending" /\ e = "resolve" -> "spent"
                [] g = "spent" /\ e = "evidence" -> "open"
                [] OTHER -> g

Active == {"work","action","check"}
Closing == {"reply","blocked","aborted"}
Init == /\ phase = "work" /\ left = Budget
        /\ local \in BOOLEAN /\ available \in SUBSET Providers
        /\ gate = "open" /\ checked = 0 /\ sent = "none" /\ answers = 0

\* "reply" includes a direct answer. A blocker is a single user-facing reply.
Finish == /\ phase = "work" /\ phase' \in {"reply","blocked"}
          /\ answers' = answers + 1 /\ UNCHANGED <<left,gate,checked,sent>>
Act == /\ phase = "work" /\ phase' = "action"
       /\ UNCHANGED <<left,gate,checked,sent,answers>>
Result == /\ phase = "action" /\ phase' = "work"
          /\ UNCHANGED <<left,answers>>
          /\ \/ /\ gate' = Gate(gate,"evidence") /\ checked' = 0 /\ sent' = "none"
             \/ UNCHANGED <<gate,checked,sent>> \* a clock read, duplicate, or checkpoint
Check == /\ phase = "work" /\ local /\ gate = "open"
         /\ phase' = "check" /\ gate' = Gate(gate,"claim")
         /\ checked' = checked + 1 /\ sent' = Choose(available)
         /\ UNCHANGED <<left,answers>>

\* Stop, continue, timeout and steering return to the normal tool-result loop.
\* Only the working model can reply or take an action. Stale replies stutter.
Resolve == /\ phase = "check" /\ phase' = "work"
           /\ gate' = Gate(gate,"resolve")
           /\ UNCHANGED <<left,checked,sent,answers>>
Cancel == /\ phase \in Active /\ phase' = "aborted"
          /\ UNCHANGED <<left,gate,checked,sent,answers>>
Tick == /\ phase \in Active /\ left > 0 /\ left' = left - 1
        /\ phase' = IF left = 1 THEN "aborted" ELSE phase
        /\ UNCHANGED <<gate,checked,sent,answers>>
Settle == /\ phase \in Closing /\ phase' = "settled"
          /\ UNCHANGED <<left,gate,checked,sent,answers>>

Next == /\ UNCHANGED <<local,available>>
        /\ (Finish \/ Act \/ Result \/ Check \/ Resolve \/ Cancel \/ Tick \/ Settle
            \/ (phase = "settled" /\ UNCHANGED vars))
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(Tick /\ UNCHANGED <<local,available>>)
        /\ WF_vars(Settle /\ UNCHANGED <<local,available>>)

Safe == /\ phase \in Active \cup Closing \cup {"settled"} /\ gate \in Gates
        /\ left \in 0..Budget /\ (phase \in Active => left > 0)
        /\ answers \in 0..1 /\ (answers = 1 => phase \in {"reply","blocked","settled"})
        /\ checked \in 0..1 /\ (checked = 1 => local)
        /\ (phase \in Active => ((gate = "pending") <=> (phase = "check")))
        /\ ((gate = "open") <=> (checked = 0))
        /\ (checked = 1 => sent = Choose(available))
        /\ (sent \in Providers => local /\ sent \in available)
        /\ (sent = "self" => available = {})
        /\ (sent = "gemini" => "luna" \notin available)
        /\ (sent = "jev" => available = {"jev"})
NoRenewal == [][left' <= left]_vars
Terminal == [][(phase \in Closing \cup {"settled"} => phase' = "settled")]_vars
EventuallySettles == <>(phase = "settled")
=============================================================================
