export const business = [
  {
    id: "meeting-commitments", name: "Meeting commitment tracker", label: "Meeting commitments and review date (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      asOf: "2027-03-15",
      commitments: [
        { id: "M-1", action: "Send the pricing proposal", owner: "Ada", due: "2027-03-12", status: "open" },
        { id: "M-2", action: "Book the security review", due: "2027-03-19", status: "open" },
        { id: "M-3", action: "Share the pilot results", owner: "Bo", due: "2027-03-22", status: "open" },
        { id: "M-4", action: "Confirm the pilot scope", owner: "Ada", due: "2027-03-08", status: "closed" }
      ]
    }),
    description: "Lists open meeting commitments that are overdue, unowned or undated on the review date.",
    steps: [
      ["Check commitments", "Validate each date and find commitment IDs that appear more than once."],
      ["Find follow-ups", "Compare open commitments with the review date and flag overdue, unowned and undated work."],
      ["Follow-up list", "Return open commitments by due date, each with its owner and next action."]
    ]
  },
  {
    id: "support-assignment", name: "Support request assignment", label: "Support agents and requests (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      agents: [
        { id: "Ada", available: true, load: 2, capacity: 4, skills: ["billing", "api"] },
        { id: "Bo", available: true, load: 1, capacity: 4, skills: ["billing"] },
        { id: "Cy", available: false, load: 0, capacity: 5, skills: ["security"] }
      ],
      requests: [
        { id: "R-101", skill: "billing", priority: "normal" },
        { id: "R-102", skill: "api", priority: "urgent" },
        { id: "R-103", skill: "security", priority: "urgent" },
        { id: "R-104", skill: "billing", priority: "low" }
      ]
    }),
    description: "Proposes an agent for each request by skill, availability and spare capacity, and escalates the rest.",
    steps: [
      ["Find skilled agents", "Match each request's skill to available agents with spare capacity, urgent requests first."],
      ["Balance the load", "Choose the agent with the lowest share of capacity in use and count each assignment before the next."],
      ["Assignment plan", "Return the proposed assignments, updated loads and the reason for each escalation."]
    ]
  },
  {
    id: "invoice-match", name: "Supplier invoice matching", label: "Order, receipts and invoice (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      order: { id: "PO-7", supplier: "Northwind", currency: "USD", lines: [
        { item: "Desk lamp", quantity: 10, unitPrice: 2500 }, { item: "Monitor arm", quantity: 4, unitPrice: 8900 }
      ] },
      receipts: [{ id: "GR-1", order: "PO-7", supplier: "Northwind", lines: [
        { item: "Desk lamp", quantity: 10 }, { item: "Monitor arm", quantity: 3 }
      ] }],
      previousInvoices: [],
      invoice: { id: "INV-42", order: "PO-7", supplier: "Northwind", currency: "USD", total: 60600, lines: [
        { item: "Desk lamp", quantity: 10, unitPrice: 2500 }, { item: "Monitor arm", quantity: 4, unitPrice: 8900 }
      ] }
    }),
    description: "Matches an invoice to its order, receipts and earlier invoices, and holds any mismatch. Makes no payment.",
    steps: [
      ["Check the documents", "Compare order, supplier and currency, and find duplicate invoices, receipts and items."],
      ["Match each line", "Compare price and quantity with the order, goods received and amounts already billed."],
      ["Match or hold", "Return a match for payment approval, or a hold with every mismatch to fix."]
    ]
  },
  {
    id: "prospect-routing", name: "Sales prospect routing", label: "Prospects, accounts and territories (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      owners: [{ id: "Ada", active: true }, { id: "Bo", active: true }, { id: "Cy", active: false }],
      accounts: [{ id: "A-1", name: "Acme", domain: "acme.example", owner: "Ada" }],
      territories: [{ id: "T-west", region: "West", owner: "Bo" }, { id: "T-east", region: "East", owner: "Cy" }],
      prospects: [
        { id: "P-1", name: "Acme Labs", account: null, domain: "acme.example", region: "West" },
        { id: "P-2", name: "Birch Foods", account: null, domain: "birch.example", region: "West" },
        { id: "P-3", name: "Cedar Works", account: null, domain: null, region: "East" }
      ]
    }),
    description: "Proposes an active owner for each prospect from its account or territory. Changes nothing in the CRM.",
    steps: [
      ["Find the account", "Look for an existing account by ID or domain and flag duplicate or conflicting records."],
      ["Apply territories", "For prospects without an account, find the one territory for their region and check its owner is active."],
      ["Routing plan", "Return each proposed owner with its source, and list prospects that need review."]
    ]
  },
  {
    id: "forecast-risk", name: "Sales forecast risk review", label: "Dated pipeline snapshot (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      asOf: "2027-03-15", currency: "USD", staleAfterDays: 14,
      deals: [
        { id: "D-1", name: "Acme renewal", owner: "Ada", stage: "commit", amount: 4800000, originalCloseDate: "2027-02-26",
          closeDate: "2027-03-31", lastActivity: "2027-03-11", nextStep: "Review the contract" },
        { id: "D-2", name: "Birch rollout", owner: "Bo", stage: "proposal", amount: 2100000, originalCloseDate: "2027-04-15",
          closeDate: "2027-04-15", lastActivity: "2027-02-20", nextStep: null },
        { id: "D-3", name: "Cedar pilot", owner: "Ada", stage: "qualified", amount: 900000, originalCloseDate: "2027-05-14",
          closeDate: "2027-05-14", lastActivity: "2027-03-12", nextStep: "Demo on March 18" }
      ]
    }),
    description: "Flags stale, slipped and past-due deals or missing next steps in a pipeline snapshot, and totals the amount at risk.",
    steps: [
      ["Check the snapshot", "Validate dates and amounts, and set aside duplicate deals and activity after the snapshot."],
      ["Test each open deal", "Check for stale activity, slipped or passed close dates and a missing next step."],
      ["Risk report", "Return the amount at risk and each risky deal with its reasons, largest first."]
    ]
  }
]
