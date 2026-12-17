import React, { useEffect, useMemo, useState } from 'react';
import { occApi } from '../lib/api';
import { BookOpen, CircleHelp, Mail, Phone, Search, ShieldCheck } from 'lucide-react';

type Article = { id: string; title: string; intro: string; sections: Array<{ heading: string; body?: string[]; bullets?: string[] }> };

const articles: Article[] = [
  {
    id: 'start',
    title: 'Welcome to the 15D Wings™ Operator Academy',
    intro: 'A practical guide to how funded missions, operator participation, readiness, evidence and financial releases work across the 15D Wings™ operator platform.',
    sections: [
      { heading: 'The operating principle', body: ['15D Wings™ is designed to bring qualified, funded demand to participating aircraft operators. Operators should not have to spend operational time chasing speculative enquiries or uncertain client payments.', 'Every flight mission invitation issued to an airline operator through the 15D Wings™ system is already funded. The applicable mission funding requirement is satisfied before the invitation is issued. This is the funded-mission principle: the operator is invited to consider a financially qualified mission, not to find a paying client.'], bullets: ['No speculative, unfunded flight invitations.', 'The mission funding foundation is established before operator invitation.', 'Funding does not mean that aircraft, crew, permits, fuel or operational readiness are automatically complete.'] },
      { heading: '100% operator payout security', body: ['For every flight mission, the full agreed operator payout is secured and allocated to that mission under the 15D Wings™ operator payout security policy. The operator portal distinguishes the agreed payout, secured allocation, amount currently withdrawable, amount already disbursed and remaining secured balance.', '100% secured does not mean 100% immediately withdrawable. Withdrawals and releases follow the applicable mission milestones, approved disbursement conditions and settlement process. A secured allocation is only described as legal escrow where the actual custody arrangement supports that description.'] },
      { heading: 'Three facts that must not be confused', bullets: ['Mission funded: the mission has satisfied the applicable client-funding requirement.', 'Operator payout secured: the full agreed operator payout is allocated and protected for the mission under the applicable funding arrangement.', 'Withdrawable: the portion that has met the relevant release conditions and is available for withdrawal.'] },
    ],
  },
  {
    id: 'codes',
    title: 'Mission references and flight classifications',
    intro: 'Read the mission reference before you assess the opportunity. It identifies the operating category and the relevant workflow.',
    sections: [
      { heading: 'Standard flight — 15D-XXXX', body: ['A standard flight mission with a planning horizon of 72 hours or more before the requested departure. The standard mission workflow applies.'] },
      { heading: 'Urgent flight — 15D-SUB72-XXXX', body: ['A mission requested inside 72 hours. It follows the same core workflow as a standard mission, but the available time is compressed. Assessments, coordination and evidence turnarounds happen faster; required readiness gates are not waived.', 'The operator and client remain responsible for arranging the required landing and other permits. If expedited processing or other special arrangements create additional costs, include those costs clearly in the quotation submitted through the dashboard. The mission is already funded for its sourcing; additional operator costs must still be transparently quoted and authorised.'] },
      { heading: 'Empty leg — 15D-MTLEG-XXXX', body: ['An empty-leg opportunity relates to an aircraft movement without the usual passenger charter demand on that sector. Availability, route, timing, pricing and applicable authorisations are shown through the Empty Legs area. An empty leg is not the same product as a purely experiential flight.'] },
      { heading: 'Pure experience flight — 15D-XPR-XXXXX', body: ['A mission created primarily for an experience rather than conventional point-to-point passenger transport. Examples include birthdays, wedding celebrations, special occasions, curated meetups and Sky Party social-networking experiences.', 'Sky Party is a name for a curated social experience in the air. It is not a permission for unruly conduct, unsafe behaviour, excessive alcohol use or disruption aboard an aircraft. All guests remain subject to operator rules, crew instructions and applicable aviation requirements.'] },
      { heading: 'Experiential add-ons on ordinary flights', body: ['A standard or other conventional mission may include experiential customisation, VIP protocols or additional passenger services. These are not automatically classified as pure experience flights. Mission-specific additions and instructions will be communicated through the operator dashboard.'] },
    ],
  },
  {
    id: 'experience',
    title: 'Experience flights and productive aircraft time',
    intro: 'Experience missions create another commercial opportunity for participating operators by helping turn suitable idle aircraft time into structured, funded demand.',
    sections: [
      { heading: 'Two experience categories', bullets: ['Pure experience flights: the flight itself is the experience, such as a birthday, wedding, celebration, curated celebrity or guest meetup, or a Sky Party networking flight.', 'Experiential add-ons: enhancements attached to an ordinary flight, such as a customised welcome, celebration arrangement or VIP protocol.'] },
      { heading: 'Operator participation', body: ['An experience opportunity is still a real aircraft operation. Operators assess aircraft availability, permitted use, passenger capacity, crew duty and readiness, airport arrangements, insurance and any other applicable requirements before confirming participation.', 'The experience description is not a substitute for the mission brief. Review the exact scope, timings, passenger profile and requested additions shown in the dashboard. Raise any operational or commercial concern before accepting.'] },
      { heading: 'Sky Party means curated, not chaotic', body: ['Sky Party is a social-networking experience in a controlled aviation environment. It is not a nightclub in the sky. Passenger conduct, cabin safety, crew authority, aircraft limitations and operator policies remain in force throughout.'] },
    ],
  },
  {
    id: 'orm',
    title: 'How the Operator Rotational Matrix works',
    intro: 'ORM is the 15D Wings™ operator allocation and rotation system. Its detailed ranking and rotation logic is proprietary.',
    sections: [
      { heading: 'What operators need to know', body: ['ORM considers operator eligibility, documented readiness, aircraft suitability, mission requirements, coverage and execution discipline. The detailed internal ranking, scoring and rotation formula is not disclosed in the operator portal.', 'There is no permanent primary position. An operator may be primary for one mission, secondary for another and a shadow or reserve option for a third. The role is mission-specific and can change as demand and readiness change.'] },
      { heading: 'Why positions rotate', body: ['Rotation supports continuity and redundancy. It helps ensure that a viable alternative can be considered if the first arrangement becomes unsuitable or unavailable. A primary assignment today does not create a permanent entitlement to future primary assignments.', 'Being listed in ORM or receiving an invitation does not guarantee selection. Mission-specific suitability and readiness remain separate gates.'] },
      { heading: 'Response discipline matters', body: ['Respond promptly to mission invitations, even when the answer is that your organisation cannot accept. Keep availability, aircraft assignment and readiness information accurate. Repeatedly missing response windows, providing inaccurate information or accepting commitments that cannot be supported may affect future consideration under the applicable operator-performance rules.'] },
    ],
  },
  {
    id: 'readiness',
    title: 'Mission readiness: what is checked',
    intro: 'Readiness is assessed against the actual route, aircraft, timing and mission intelligence. Not every mission requires the same documents or the same checks.',
    sections: [
      { heading: 'Aircraft availability and setup', bullets: ['Confirm that the proposed aircraft is available for the required window.', 'Confirm the aircraft configuration, capacity and mission suitability.', 'Provide the MEL or the latest relevant technical document requested by Mission Intelligence for that mission.', 'Where a current aircraft-level document is already on file and remains valid and relevant, the system may reuse it. Upload a new version when it is outdated, superseded or specifically requested.'] },
      { heading: 'Maintenance compatibility is a hard gate', body: ['Mission Intelligence analyses submitted aircraft and technical records against route-specific conditions. For example, a route into an icing environment may require confirmation that the aircraft has the required functioning ice-protection or de-icing capability.', 'If a mission-critical maintenance limitation or defect makes the aircraft unsuitable for the route, the aircraft cannot proceed on that mission. The mission must be held and the ORM process may pivot to a suitable alternative. Do not attempt to resolve a hard technical incompatibility by relying on a later permit or fuel arrangement.'] },
      { heading: 'Crew readiness', body: ['The operator confirms that the proposed crew are available, appropriately rostered and ready for the assigned duty window. This check concerns operational availability and shift readiness in the operator’s organisation. The operator remains responsible for its own licensing, qualification, duty-time and regulatory obligations.'] },
      { heading: 'Permits and fuel', body: ['Permits and fuel are important readiness items, but they may be capable of resolution during the mission workflow. Their status, lead time, jurisdiction, supplier availability and cost must be assessed honestly. For urgent missions, quote additional expedited permit or supplier charges clearly and early.', 'A permit or fuel item that is still pending is not the same as a known aircraft maintenance incompatibility. The system tracks the difference and applies the relevant deadline and pivot rules.'] },
      { heading: 'Ground protocol', body: ['Ground protocol provides a practical cross-check of relevant mission information and submitted evidence. It helps confirm that the arrangements and records shown in the dashboard correspond with the situation on the ground. It is an additional coordination check, not a replacement for the operator’s own checks or the PIC’s authority.'] },
    ],
  },
  {
    id: 'same-day',
    title: 'Same-day and Sub-72 missions',
    intro: 'Urgency compresses the clock. It does not remove the requirements.',
    sections: [
      { heading: 'The accelerated workflow', body: ['The Sub-72 workflow follows the same core stages as a standard mission: mission review, operator response, aircraft and crew assessment, technical checks, permit and fuel coordination, ground protocol, evidence updates and readiness confirmation. The difference is that the available time is shorter and the stages run on an accelerated schedule.', 'Operators should respond quickly, state genuine availability and identify blockers immediately. Silence is not a readiness update.'] },
      { heading: 'Quotes and expedited costs', body: ['The operator and client are responsible for obtaining the required landing permits and related clearances within the available time. If an expedited permit, special handling, positioning or supplier arrangement carries an additional charge, include the amount, currency, reason and supporting basis in the quotation submitted through the dashboard.', 'Do not assume that a funded mission automatically authorises every extra expense. Additional costs must be disclosed, reviewed and authorised under the mission’s commercial and disbursement rules.'] },
      { heading: 'When the timeline is not viable', body: ['If a required technical, crew, permit, airport or supplier condition cannot be met within the available window, state that promptly. The mission may be delayed, held, reassigned or pivoted. Never represent a compressed timeline as permission to bypass a required check.'] },
    ],
  },
  {
    id: 'funds',
    title: 'Payout security, expenses and disbursement',
    intro: 'The platform separates mission funding, operator payout allocation, expense authorisation and actual withdrawal.',
    sections: [
      { heading: '100% payout security', body: ['The full agreed operator payout is secured and allocated for each flight mission under the applicable funding arrangement. The dashboard should show the agreed payout, secured allocation, currently withdrawable amount, disbursed amount and remaining secured amount as separate figures.', 'Milestone-based releases determine when amounts become withdrawable. The full payout being secured does not mean every amount is immediately released.'] },
      { heading: 'Eligible mission expenses', body: ['Mission expenses must be necessary, directly attributable to the identified mission and supported by evidence. Examples may include aircraft positioning, landing and parking charges, navigation charges, ground handling, fuel, permits and flight-specific supplier mobilisation.', 'General overhead, unrelated expenses, duplicate charges, previously funded items and unsupported costs are not automatically eligible.'] },
      { heading: 'Evidence and submission', bullets: ['Include the mission reference in every submission.', 'Identify the expense, supplier or beneficiary, amount, currency, reason and required payment date.', 'Attach the relevant invoice, quote, tariff, supplier instruction, receipt or other supporting evidence.', 'Disclose advances, deposits, credits, prior payments, refunds and other settlement arrangements.', 'An invoice is not proof that an expense has been paid. A receipt alone does not prove that the expense is eligible for mission funding.'] },
      { heading: 'Cost-incurring and non-cost-incurring activity', body: ['A cost-incurring activity creates a genuine mission expense, such as permit processing, positioning, approved crew transport, fuel supplier payment or ground handling. It may qualify for an approved disbursement when the required evidence and conditions are met.', 'A non-cost-incurring activity, such as assigning an aircraft already in the fleet, allocating existing crew, internal scheduling, using an existing fuel credit or submitting an existing document, supports readiness but does not create an artificial reimbursement claim. Neither category changes the agreed contract value by itself.'] },
      { heading: 'Reconciliation', body: ['Use advances only for the approved purpose. Retain supplier confirmations and receipts, confirm receipt of funds where requested, and disclose unused balances, excess funds, supplier refunds or changes in the underlying cost.'] },
    ],
  },
  {
    id: 'pivot',
    title: 'Pivot protocol and common blockers',
    intro: 'Pivot is a continuity mechanism. It protects mission viability when an operator, aircraft or supporting arrangement can no longer meet the mission requirements.',
    sections: [
      { heading: 'Absolute technical stop', body: ['A mission-critical maintenance incompatibility is a hard stop. If the aircraft’s current technical condition or equipment cannot satisfy a required mission condition—for example, required ice-protection capability for an icing route—the aircraft must not be treated as suitable for that mission. The system may need to pivot to another aircraft or operator.'] },
      { heading: 'Items that may be resolved', body: ['Fuel availability and permits can sometimes be secured later in the workflow, depending on the airport, jurisdiction, supplier, timing and evidence. They must still be completed by the applicable deadline. A pending item is not automatically a failure, but an item that cannot be resolved in time can make the mission unviable.'] },
      { heading: 'Crew and aircraft availability', body: ['If the proposed crew are not available for the required shift, or the aircraft is not actually available for the mission window, notify the platform immediately. Do not hold a mission with an assumed crew or aircraft. The operator’s own roster and availability confirmation are essential.'] },
      { heading: 'Information integrity', body: ['If uploaded records, quoted costs, aircraft details or operational updates conflict, correct the information promptly and provide the supporting evidence. Repeatedly withholding information or providing contradictory updates can trigger additional review and affect operator performance standing.'] },
    ],
  },
  {
    id: 'scores',
    title: 'OII, mission readiness and response discipline',
    intro: 'These concepts are related, but they are not interchangeable.',
    sections: [
      { heading: 'Operator standing', body: ['OII is the Operator Integrity Index used by 15D Wings™ to assess operator performance and integrity over time. Existing platform records include response and execution-related factors, document accuracy and incident history. Operators should treat their displayed score and explanations as the authoritative summary available to them.'] },
      { heading: 'Mission readiness', body: ['Mission readiness is specific to a particular mission, aircraft, crew, route and time window. A strong operator standing does not make an unsuitable aircraft suitable for a mission. A single mission blocker does not automatically describe the operator’s entire standing.'] },
      { heading: 'Prompt responses', body: ['Respond within the deadline shown in the mission invitation. If you cannot accept, decline promptly and accurately. If you need clarification, ask early. Prompt, truthful communication helps the system rotate to another suitable option without wasting the mission window.'] },
      { heading: 'Academy knowledge checks', body: ['The Academy includes learning checks to help operators understand the operating rules. Completion and results should be recorded by the platform and incorporated into OII only under a published, server-side scoring rule. The browser must never be treated as the authority for an official OII score.'] },
    ],
  },
  {
    id: 'charts',
    title: 'Mission charts and mission communications',
    intro: 'The dashboard is the authoritative place to follow mission information and coordination updates.',
    sections: [
      { heading: 'Mission charts', body: ['When a mission has reached the required level of solidity and viability, a mission chart is made available through the relevant mission view. It is intended to bring the key mission details and progress into one place. The mission-chart experience is being developed; its final layout and functions may evolve. Continue to rely on the current mission record and official dashboard notices until the chart is available.'] },
      { heading: 'Mission updates', body: ['Review the mission reference, route, requested timing, aircraft requirements, operator response deadline, evidence requests and current status. Keep the dashboard updated when availability, aircraft assignment, crew readiness, cost or supporting evidence changes.'] },
    ],
  },
  {
    id: 'help',
    title: 'Help, support and reaching the ICC',
    intro: 'If something is unclear, contact the Internal Command Centre through the available support channels.',
    sections: [
      { heading: 'In-dashboard support', body: ['Use the Help & Support console to find guidance and, where enabled, start a conversation with the ICC. Keep the mission reference handy so the team can locate the correct record.'] },
      { heading: 'Email and calls', body: ['You can contact the ICC by email or use the call function provided in the operator dashboard when it is available. Include the mission reference, a concise description of the issue and any relevant evidence. For urgent mission blockers, use the fastest available dashboard contact route and do not rely on an unattended email alone.'] },
      { heading: 'What to include', bullets: ['Mission reference and organisation name.', 'The exact issue and when it arose.', 'The action already taken and the decision or clarification needed.', 'Relevant document, supplier or airport references.'] },
    ],
  },
  {
    id: 'payouts',
    title: 'Payouts, virtual accounts and stablecoin settlement',
    intro: 'Understand the standard settlement routes and the difference between a virtual account, a secured mission allocation and a withdrawable balance.',
    sections: [
      { heading: 'Operators receiving settlement in Nigeria', body: ['The standard settlement route is an approved NGN Dedicated Virtual Account (DVA) or other eligible virtual-account arrangement. A DVA is a dedicated account reference that helps identify and reconcile funds to the correct operator or transaction.', 'The virtual-account model is designed to support efficient, potentially same-day financial settlement. Actual timing depends on bank and provider cut-off times, compliance checks, transaction validation, service availability and any applicable restrictions. Same-day settlement is not guaranteed.'] },
      { heading: 'Operators based outside Nigeria', body: ['The standard international settlement preference is USDT stablecoin because of its speed and flexibility, subject to operator eligibility, supported asset and network, wallet verification, screening and written confirmation of the payout instructions. Where the provider, network and compliance checks permit, this route is intended to support same-day settlement. Actual completion depends on network confirmations, wallet screening, provider processing windows and service availability; same-day settlement is not unconditional or guaranteed.', 'If your organisation prefers a different payment method, contact the ICC before payout instructions are finalised. The ICC will confirm which routes are available for your jurisdiction and account. Never send funds to an unverified wallet or use a different network from the one confirmed for the transaction.'] },
      { heading: 'Financial providers and verification', body: ['15D Wings™ works with financial providers that hold the relevant Central Bank of Nigeria (CBN) and/or Securities and Exchange Commission (SEC) Nigeria authorisations for the specific regulated services they provide. These authorisations are product- and jurisdiction-specific. The applicable provider, licence or registration category and service route will be identified during payout onboarding or in the transaction instructions.', 'KYC, account creation, payout-destination verification and activation are separate controls. A submitted bank account or wallet address is not active until the relevant verification and approval steps are complete. Never share private keys, seed phrases or wallet recovery codes.'] },
      { heading: 'Keep the balances distinct', bullets: ['Agreed payout: the commercial amount agreed for the operator.', 'Secured allocation: the amount allocated to the mission under the applicable funding arrangement.', 'Withdrawable balance: the amount that has met release conditions.', 'Disbursed amount: the amount already paid.', 'Remaining secured balance: the portion still allocated and not yet released.'] },
    ],
  },
  {
    id: 'disbursement-evidence',
    title: 'Disbursement, expense evidence and reconciliation',
    intro: 'Every expense request must be necessary, attributable to a specific mission and supported by evidence.',
    sections: [
      { heading: 'Eligible mission expenses', bullets: ['Aircraft positioning or repositioning.', 'Landing, parking, navigation and ground-handling charges.', 'Fuel, permits and regulatory charges.', 'Approved crew positioning or flight-specific supplier mobilisation.', 'Other necessary costs directly attributable to the identified mission.'] },
      { heading: 'What to submit', body: ['Provide the mission reference, expense category and description, supplier or beneficiary, amount and currency, reason, required payment date and supporting documents. Disclose deposits, advances, existing fuel credits, prior funding, refunds, discounts and other settlement arrangements.', 'For email evidence, use the subject format [MISSION REFERENCE] – [EXPENSE CATEGORY] – [AIRPORT / LOCATION]. Attach legible invoices, quotes, payment instructions, authority assessments, tariffs, receipts or proof of payment as applicable. An invoice is not proof of payment, and a receipt alone does not prove that an expense was eligible.'] },
      { heading: 'Cost-incurring and non-cost-incurring readiness', body: ['Cost-incurring items may support a phased disbursement when the expense is approved, necessary, evidenced and due. Non-cost-incurring items—such as assigning existing fleet aircraft, allocating existing crew, internal scheduling or reusing valid documents—advance readiness but do not create artificial reimbursement claims. Neither category reduces the agreed operator contract value.'] },
      { heading: 'Reconciliation', body: ['Use advances only for the approved expense. Retain supplier confirmations and receipts, report unused funds, excess payments, refunds and credits, and cooperate with reconciliation. A submission is not approval; each request is reviewed for mission relevance, necessity, evidence sufficiency, beneficiary and amount consistency, duplication and timing.'] },
    ],
  },
  {
    id: 'mission-chat',
    title: 'Mission chat and contacting the ICC',
    intro: 'Mission communications should be easy to locate, tied to the correct mission and visible to the authorised operator and ICC teams.',
    sections: [
      { heading: 'Mission chat: OCC ↔ ICC', body: ['The mission chat is intended to be a small, mission-specific conversation panel between the operator’s OCC users and the 15D Internal Command Centre (ICC). It should remain attached to the mission record so both teams can follow clarifications, evidence requests, updates and coordination in context.', 'Use the mission reference in the conversation and keep messages factual. The chat is a coordination and record-keeping channel; it does not replace a signed contract, formal expense approval, regulatory reporting, emergency procedures or the Pilot-in-Command’s authority. Do not use WhatsApp as the official mission record channel.'] },
      { heading: 'ICC email addresses', bullets: ['Operations and mission matters: ops@15dwings.com.ng', 'ICC support and assistance: icc@15dwings.com.ng'] },
      { heading: 'When emailing', body: ['Include the mission reference, organisation name, concise issue description and relevant evidence. Use CC recipients only where they are authorised to receive the information. For an urgent mission blocker, use the fastest available in-platform route and do not rely on an unattended email alone.'] },
    ],
  },
];

type AcademyFeedbackItem = {
  question_id: string;
  selected_option_index: number;
  correct_option_index: number;
  correct: boolean;
  explanation: string;
};

export const HelpSupportView: React.FC<{
  academyRequired?: boolean;
  onAcademyCompleted?: (score: number) => void;
}> = ({ academyRequired = false, onAcademyCompleted }) => {
  const [activeArticle, setActiveArticle] = useState(articles[0].id);
  const [query, setQuery] = useState('');
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [assessmentLoading, setAssessmentLoading] = useState(true);
  const [assessmentError, setAssessmentError] = useState<string | null>(null);
  const [assessment, setAssessment] = useState<Awaited<ReturnType<typeof occApi.getAcademyAssessment>> | null>(null);
  const [feedback, setFeedback] = useState<AcademyFeedbackItem[]>([]);
  const [result, setResult] = useState<{ score: number; passed: boolean; attempt_number?: number } | null>(null);

  useEffect(() => {
    let active = true;
    occApi.getAcademyAssessment()
      .then((data) => { if (active) { setAssessment(data); if (data.status === 'PASSED') onAcademyCompleted?.(Number(data.academic_score || 0)); } })
      .catch((error) => { if (active) setAssessmentError(error instanceof Error ? error.message : 'Academy assessment could not be loaded.'); })
      .finally(() => { if (active) setAssessmentLoading(false); });
    return () => { active = false; };
  }, []);

  const quiz = assessment?.questions || [];
  const allAnswered = quiz.length > 0 && quiz.every((item) => answers[item.id] !== undefined);

  const submitAssessment = async () => {
    if (!allAnswered || submitting) return;
    setSubmitting(true);
    setAssessmentError(null);
    try {
      const response = await occApi.submitAcademyAssessment(answers, crypto.randomUUID());
      const score = Number(response.score ?? response.academic_score ?? 0);
      setSubmitted(true);
      setResult({ score, passed: response.passed, attempt_number: response.attempt_number });
      setFeedback(response.feedback || []);
      if (response.passed) onAcademyCompleted?.(Number(response.academic_score ?? score));
      const refreshed = await occApi.getAcademyAssessment();
      setAssessment(refreshed);
    } catch (error) {
      setAssessmentError(error instanceof Error ? error.message : 'Your assessment could not be recorded. Please retry.');
    } finally {
      setSubmitting(false);
    }
  };
  const filtered = useMemo(() => articles.filter((article) => {
    const haystack = [article.title, article.intro, ...article.sections.flatMap((s) => [s.heading, ...(s.body || []), ...(s.bullets || [])])].join(' ').toLowerCase();
    return haystack.includes(query.trim().toLowerCase());
  }), [query]);
  const current = articles.find((article) => article.id === activeArticle) || articles[0];

  return (
    <div className="min-h-screen -m-4 sm:-m-6 lg:-m-8 bg-white text-slate-900 p-4 sm:p-6 lg:p-8" style={{ fontFamily: 'Lexend, sans-serif' }}>
      <div className="max-w-6xl mx-auto space-y-7">
        <section className="rounded-2xl bg-[#F7F9FC] border border-slate-200 p-6 sm:p-8">
          <div className="text-[10px] tracking-[0.18em] text-[#1877F2] font-semibold mb-3">15D WINGS™ · OPERATOR EDUCATION</div>
          <h2 className="font-display-syncopate text-xl sm:text-2xl leading-relaxed text-slate-950">OPERATOR ACADEMY & DOCTRINE CENTRE</h2>
          <p className="text-sm text-slate-600 leading-7 mt-4 max-w-3xl">The practical guide to funded missions, operator rotation, readiness, evidence, payout security and mission execution. Read the relevant module before responding to a mission. It is shorter than learning the hard way.</p>
          <div className="grid sm:grid-cols-3 gap-3 mt-6">
            <div className="bg-white border border-slate-200 rounded-xl p-4"><div className="text-xs text-slate-500">MISSION INVITATIONS</div><div className="font-semibold text-slate-900 mt-1">Already funded</div><p className="text-xs leading-5 text-slate-500 mt-1">No speculative, unfunded flight invitations.</p></div>
            <div className="bg-white border border-slate-200 rounded-xl p-4"><div className="text-xs text-slate-500">OPERATOR PAYOUT</div><div className="font-semibold text-slate-900 mt-1">100% secured</div><p className="text-xs leading-5 text-slate-500 mt-1">Release remains milestone-based.</p></div>
            <div className="bg-white border border-slate-200 rounded-xl p-4"><div className="text-xs text-slate-500">READINESS</div><div className="font-semibold text-slate-900 mt-1">Evidence-led</div><p className="text-xs leading-5 text-slate-500 mt-1">Funding does not replace operational checks.</p></div>
          </div>
        </section>

        <div className="grid lg:grid-cols-[280px_minmax(0,1fr)] gap-6 items-start">
          <aside className="border border-slate-200 rounded-2xl p-4 bg-white lg:sticky lg:top-24">
            <label className="flex items-center gap-2 border border-slate-200 rounded-xl px-3 py-2.5 text-slate-500"><Search size={15}/><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the Academy" className="w-full outline-none text-xs text-slate-800 placeholder:text-slate-400"/></label>
            <div className="text-[10px] tracking-widest text-slate-400 font-semibold mt-5 mb-2">LEARNING MODULES</div>
            <nav className="space-y-1 max-h-[65vh] overflow-auto">
              {filtered.map((article) => <button key={article.id} onClick={() => setActiveArticle(article.id)} className={`w-full text-left px-3 py-2.5 rounded-lg text-xs leading-5 transition ${activeArticle === article.id ? 'bg-[#EAF2FF] text-[#145FC2] font-semibold' : 'text-slate-600 hover:bg-slate-50'}`}>{article.title}</button>)}
              {filtered.length === 0 && <p className="text-xs text-slate-500 p-3">No module matches that search.</p>}
            </nav>
          </aside>

          <section className="min-w-0 space-y-5">
            <article className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-7">
              <div className="text-[10px] tracking-widest text-[#1877F2] font-semibold">OPERATOR ACADEMY / {String(articles.findIndex((a) => a.id === current.id) + 1).padStart(2, '0')}</div>
              <h3 className="font-display-syncopate text-base sm:text-lg text-slate-950 leading-relaxed mt-3">{current.title}</h3>
              <p className="text-sm leading-7 text-slate-600 mt-3">{current.intro}</p>
              <div className="space-y-5 mt-7">
                {current.sections.map((section) => <section key={section.heading} className="border-t border-slate-100 pt-5">
                  <h4 className="text-sm font-semibold text-slate-900">{section.heading}</h4>
                  {section.body?.map((paragraph, i) => <p key={i} className="text-sm leading-7 text-slate-600 mt-3">{paragraph}</p>)}
                  {section.bullets && <ul className="list-disc pl-5 mt-3 space-y-2 text-sm leading-6 text-slate-600">{section.bullets.map((item) => <li key={item}>{item}</li>)}</ul>}
                </section>)}
              </div>
            </article>

            <section className="rounded-2xl border border-slate-200 bg-[#F8FAFC] p-5 sm:p-7">
              <div className="flex items-center gap-2 text-[#1877F2]"><ShieldCheck size={18}/><span className="text-[10px] tracking-widest font-semibold">OPERATOR VERIFICATION / KNOWLEDGE ASSESSMENT</span></div>
              <h3 className="font-display-syncopate text-sm text-slate-950 mt-3">OPERATOR ACADEMY ASSESSMENT</h3>
              {assessment?.status === 'PASSED' ? (
                <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                  <div className="text-sm font-semibold text-emerald-800">Assessment completed</div>
                  <p className="text-xs leading-6 text-emerald-700 mt-1">Your organisation has passed this Academy assessment. Recorded academic score: {assessment.academic_score ?? result?.score ?? '—'}%. The academic component contributes 10% of the OII calculation.</p>
                </div>
              ) : (
                <p className="text-xs text-slate-500 leading-6 mt-2">Complete this assessment to satisfy the Operator Academy verification requirement. A passing result is recorded against your organisation’s permanent ORM operator identity and contributes 10% to its OII.</p>
              )}
              {academyRequired && assessment?.status !== 'PASSED' && (
                <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                  Required verification outstanding. This remains on your dashboard and your organisation is not ORM-eligible until the assessment is passed.
                </div>
              )}
              {assessmentLoading && <p className="text-xs text-slate-500 mt-4">Loading your official assessment…</p>}
              {assessmentError && <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">{assessmentError}</div>}
              {!assessmentLoading && assessment && assessment.status !== 'PASSED' && !result && (
                <>
                  <div className="space-y-5 mt-5">
                    {quiz.map((item, index) => {
                      const itemFeedback = feedback.find((entry) => entry.question_id === item.id);
                      return <div key={item.id} className="bg-white rounded-xl border border-slate-200 p-4">
                        <p className="text-sm font-medium text-slate-900">{index + 1}. {item.question}</p>
                        <div className="grid gap-2 mt-3">
                          {item.options.map((option, optionIndex) => <label key={option} className={`flex gap-2 items-start text-xs leading-5 rounded-lg border p-3 cursor-pointer ${answers[item.id] === optionIndex ? 'border-[#1877F2] bg-[#EFF6FF]' : 'border-slate-200 hover:bg-slate-50'}`}>
                            <input type="radio" name={`academy-${item.id}`} checked={answers[item.id] === optionIndex} disabled={submitting} onChange={() => { setAnswers((prev) => ({ ...prev, [item.id]: optionIndex })); setSubmitted(false); setResult(null); setFeedback([]); }} className="mt-0.5 accent-[#1877F2]"/>
                            <span className="text-slate-700">{option}</span>
                          </label>)}
                        </div>
                        {submitted && itemFeedback && <p className={`text-xs mt-3 leading-5 ${itemFeedback.correct ? 'text-emerald-700' : 'text-amber-700'}`}>{itemFeedback.correct ? 'Correct. ' : 'Not quite. '}{itemFeedback.explanation}</p>}
                      </div>;
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 mt-5">
                    <button disabled={!allAnswered || submitting} onClick={submitAssessment} className="rounded-lg bg-[#1877F2] text-white px-4 py-2.5 text-xs font-medium disabled:opacity-40">{submitting ? 'Recording assessment…' : 'Submit official assessment'}</button>
                    <button disabled={submitting} onClick={() => { setAnswers({}); setSubmitted(false); setFeedback([]); setResult(null); }} className="rounded-lg border border-slate-300 text-slate-600 px-4 py-2.5 text-xs disabled:opacity-40">Reset answers</button>
                  </div>
                  <p className="text-[11px] leading-5 text-slate-500 mt-4">Pass mark: {assessment.pass_score}%. Your answers are graded by the authenticated server. Attempts are recorded in an append-only assessment history; browser-side score changes cannot alter your official result. You may retry if you do not pass.</p>
                </>
              )}
              {assessment && assessment.status !== 'PASSED' && result && (
                <div className="mt-5 rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-sm font-semibold text-slate-900">Assessment attempt recorded</div>
                  <p className={`text-2xl font-semibold mt-2 ${result.passed ? 'text-emerald-700' : 'text-amber-700'}`}>{result.score}%</p>
                  <p className="text-xs text-slate-600 mt-1">Attempt {result.attempt_number ?? '—'} · Pass mark {assessment.pass_score}% · {result.passed ? 'Passed' : 'Not yet passed'}</p>
                  <p className="text-xs leading-5 text-slate-500 mt-2">The questions have been closed for this attempt. Your recorded score is retained. You can review the learning modules and retake the assessment when ready.</p>
                  <button type="button" onClick={() => { setAnswers({}); setSubmitted(false); setFeedback([]); setResult(null); }} className="mt-3 rounded-lg border border-slate-300 text-slate-700 px-4 py-2 text-xs font-semibold">Retake assessment</button>
                </div>
              )}
            </section>

            <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-7">
              <div className="flex items-center gap-2 text-[#1877F2]"><CircleHelp size={18}/><span className="text-[10px] tracking-widest font-semibold">ICC SUPPORT</span></div>
              <h3 className="font-display-syncopate text-sm text-slate-950 mt-3">NEED A HUMAN RESPONSE?</h3>
              <p className="text-sm text-slate-600 leading-7 mt-3">Use the in-dashboard chat, email or call options when available. Include your mission reference and the exact issue so the ICC can find the right record quickly.</p>
              <div className="grid sm:grid-cols-3 gap-3 mt-5">
                <div className="border border-slate-200 rounded-xl p-4"><BookOpen size={17} className="text-[#1877F2]"/><div className="text-xs font-semibold mt-2">Help articles</div><p className="text-[11px] text-slate-500 leading-5 mt-1">Start with the relevant module above.</p></div>
                <div className="border border-slate-200 rounded-xl p-4"><Mail size={17} className="text-[#1877F2]"/><div className="text-xs font-semibold mt-2">Operations email</div><a href="mailto:ops@15dwings.com.ng" className="text-[11px] text-[#1877F2] leading-5 mt-1 block">ops@15dwings.com.ng</a><a href="mailto:icc@15dwings.com.ng" className="text-[11px] text-[#1877F2] leading-5 mt-1 block">icc@15dwings.com.ng · Support</a></div>
                <div className="border border-slate-200 rounded-xl p-4"><Phone size={17} className="text-[#1877F2]"/><div className="text-xs font-semibold mt-2">Call ICC</div><p className="text-[11px] text-slate-500 leading-5 mt-1">Use the dashboard call function when enabled.</p></div>
              </div>
            </section>
            <p className="text-[11px] leading-5 text-slate-400 px-1">This Academy is operational guidance. Applicable contracts, mission-specific instructions, operator procedures and legal or regulatory requirements take precedence where relevant. The operator and its authorised personnel retain their statutory and operational responsibilities, including the PIC’s authority.</p>
          </section>
        </div>
      </div>
    </div>
  );
};
