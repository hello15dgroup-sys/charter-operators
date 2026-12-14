import React, { useState } from 'react';
import {
  ArrowDownToLine,
  Building2,
  FileUp,
  Landmark,
  Plus,
  RefreshCw,
  ShieldCheck,
  UserPlus,
  Wallet,
} from 'lucide-react';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { friendlyBackendMessage } from '../lib/plainLanguage';
import type {
  FinancialAccountApplication,
  FinancialProduct,
  KycApplication,
  LedgerEntry,
  MissionPayoutRecord,
  PayoutDestination,
  ResourceControls,
  WalletBalances,
  WithdrawalRequest,
} from '../types/occ';

interface FinancialsOficViewProps {
  kyc: ResourceControls<KycApplication>;
  products: FinancialProduct[];
  accounts: Array<ResourceControls<FinancialAccountApplication>>;
  destinations: Array<ResourceControls<PayoutDestination>>;
  wallet: WalletBalances;
  missionPayouts: MissionPayoutRecord[];
  withdrawals: Array<ResourceControls<WithdrawalRequest>>;
  ledger: LedgerEntry[];
  permissions: string[];
  onAddKycParty: (
    appId: string,
    payload: { party_type: string; full_name: string; date_of_birth: string; ownership_percentage: number; nationality_code: string; residence_country_code: string; control_basis: string },
  ) => Promise<void>;
  onSubmitKycEvidence: (appId: string, formData: FormData) => Promise<void>;
  onSubmitKycToProvider: (
    appId: string,
    payload: { source_of_funds: string; jurisdiction_code: string },
  ) => Promise<void>;
  onRefreshCompliance: () => Promise<void>;
  onApplyDva: (payload: {
    product_id: string;
    account_kind: string;
    currency_code: string;
    network: string;
  }) => Promise<void>;
  onRegisterDestination: (payload: {
    destination_type: string; label: string; currency: string; asset: string; beneficiary_name: string;
    jurisdiction_code: string; transfer_rail?: string; bank_name?: string; bank_code?: string;
    account_number?: string; swift_bic?: string; iban?: string; bank_address?: string; branch_name?: string;
    routing_number?: string; wallet_address?: string; network_name?: string; chain_id?: string;
  }) => Promise<void>;
  onVerifyDestination: (id: string) => Promise<void>;
  onRequestWithdrawal: (payload: {
    destination_id: string;
    amount: string;
    currency: string;
    idempotency_key: string;
    description?: string;
  }) => Promise<void>;
  onCancelWithdrawal: (id: string) => Promise<void>;
  onSimulateWebhook: (eventType: string, resourceId: string) => Promise<void>;
}

export const FinancialsOficView: React.FC<FinancialsOficViewProps> = ({
  kyc,
  products,
  accounts,
  destinations,
  wallet,
  missionPayouts,
  withdrawals,
  ledger,
  permissions,
  onAddKycParty,
  onSubmitKycEvidence,
  onSubmitKycToProvider,
  onRefreshCompliance,
  onApplyDva,
  onRegisterDestination,
  onVerifyDestination,
  onRequestWithdrawal,
  onCancelWithdrawal,
  onSimulateWebhook,
}) => {
  const [sourceOfFunds, setSourceOfFunds] = useState(
    kyc.data.source_of_funds || 'Charter aviation & ACMI revenue',
  );
  const [jurisdictionCode, setJurisdictionCode] = useState(kyc.data.jurisdiction_code || 'NG');
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [evidenceType, setEvidenceType] = useState('CORPORATE_REGISTRATION');

  const [showAddParty, setShowAddParty] = useState(false);
  const [partyType, setPartyType] = useState('BENEFICIAL_OWNER');
  const [partyName, setPartyName] = useState('');
  const [partyOwnership, setPartyOwnership] = useState('25');
  const [partyNationality, setPartyNationality] = useState('NG');
  const [partyDateOfBirth, setPartyDateOfBirth] = useState('');
  const [partyResidence, setPartyResidence] = useState('NG');
  const [partyControlBasis, setPartyControlBasis] = useState('Beneficial ownership / control');

  const [selectedProductId, setSelectedProductId] = useState(products[0]?.product_id || '');
  const activeProduct =
    products.find((p) => p.product_id === selectedProductId) || products[0] || null;

  const [showNewDest, setShowNewDest] = useState(false);
  const [destType, setDestType] = useState<'BANK_ACCOUNT' | 'STABLECOIN_DVA'>('BANK_ACCOUNT');
  const [destLabel, setDestLabel] = useState('');
  const [destCurrency, setDestCurrency] = useState('NGN');
  const [destBeneficiary, setDestBeneficiary] = useState(kyc.data.legal_entity_name || '');
  const [destCountry, setDestCountry] = useState(kyc.data.jurisdiction_code || 'NG');
  const [transferRail, setTransferRail] = useState<'LOCAL' | 'SWIFT_WIRE'>('LOCAL');
  const [bankName, setBankName] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [swiftBic, setSwiftBic] = useState('');
  const [iban, setIban] = useState('');
  const [bankAddress, setBankAddress] = useState('');
  const [branchName, setBranchName] = useState('');
  const [routingNumber, setRoutingNumber] = useState('');
  const [walletAddress, setWalletAddress] = useState('');
  const [networkName, setNetworkName] = useState('');

  const verifiedDestinations = destinations.filter((d) => d.status === 'VERIFIED');
  const [wdDestId, setWdDestId] = useState(verifiedDestinations[0]?.data.id || '');
  const [wdAmount, setWdAmount] = useState('5000.00');
  const [wdDesc, setWdDesc] = useState('Company bank transfer');

  const financeUnavailable = kyc.status === 'UNAVAILABLE' || wallet.currency === '—' || products.length === 0;
  const canKyc = permissions.includes('SUBMIT_KYC') && kyc.status !== 'UNAVAILABLE';
  const canDva = permissions.includes('APPLY_FINANCIAL_ACCOUNT') && kyc.status !== 'UNAVAILABLE' && products.length > 0;
  const canEditDest = permissions.includes('EDIT_PAYOUT_DESTINATION') && kyc.status !== 'UNAVAILABLE' && products.length > 0;
  const canWithdraw = permissions.includes('REQUEST_WITHDRAWAL') && wallet.currency !== '—' && verifiedDestinations.length > 0;

  const kycVerified = kyc.status === 'VERIFIED';
  const kycInReview = ['SUBMITTED', 'PROVIDER_REVIEW', 'RESUBMITTED', 'UNDER_REVIEW'].includes(
    kyc.status,
  );
  const selectedDest =
    verifiedDestinations.find((d) => d.data.id === (wdDestId || verifiedDestinations[0]?.data.id)) ||
    verifiedDestinations[0];

  const accountReady = accounts.some((a) => ['ISSUED', 'ACTIVE'].includes(a.status));

  return (
    <div className="space-y-6">
      {/* Stage 5 Intro */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
              Company Verification, Settlement Accounts &amp; Payouts
            </div>
            <h2 className="font-display-syncopate text-sm sm:text-base text-white mt-1">
              Set up your company finances.
            </h2>
            <p className="text-xs text-[#B4B2C8] mt-1">
              To receive payments through 15D Wings™, we need to verify your company&apos;s financial information.
            </p>
          </div>
        </div>

        {/* Two Distinct Progress Items */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <NeoInset className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-white font-medium">Company financial verification</div>
              <div className="text-[11px] text-[#9E9CB5] mt-0.5">
                {kycVerified
                  ? 'Your verification is complete.'
                  : kycInReview
                  ? 'Your company financial details are being reviewed.'
                  : 'Submit your company ownership and source-of-funds details.'}
              </div>
            </div>
            <AuthoritativeStateText status={kyc.status} />
          </NeoInset>

          <NeoInset className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-white font-medium">Financial account application</div>
              <div className="text-[11px] text-[#9E9CB5] mt-0.5">
                {accountReady
                  ? 'Your financial account is ready.'
                  : accounts.length > 0
                  ? 'Your account application is being processed.'
                  : kycVerified
                  ? 'Apply for a receiving account below.'
                  : 'Available once your company verification is complete.'}
              </div>
            </div>
            <AuthoritativeStateText
              status={accountReady ? 'ISSUED' : accounts[0]?.status || 'NOT_STARTED'}
            />
          </NeoInset>
        </div>
      </NeoCard>

      {/* Balance Summary Strip */}
      {financeUnavailable && (
        <NeoCard className="border border-amber-400/20 bg-amber-400/[0.04] p-4">
          <p className="text-xs text-amber-200">Financial services are not fully available.</p>
          <p className="text-[11px] text-[#B4B2C8] mt-1">Unknown balances are withheld and provider-dependent actions remain disabled until the relevant services respond.</p>
        </NeoCard>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <NeoCard className="p-5 space-y-1">
          <div className="text-[11px] text-[#9E9CB5]">Available balance</div>
          <div className="font-mono-tabular text-xl text-emerald-300 font-medium">
            {wallet.currency === '—' ? '—' : `${Number(wallet.available_balance).toLocaleString()} ${wallet.currency}`}
          </div>
          <div className="text-[11px] text-[#B4B2C8]">Ready for withdrawal</div>
        </NeoCard>
        <NeoCard className="p-5 space-y-1">
          <div className="text-[11px] text-[#9E9CB5]">Withdrawals in progress</div>
          <div className="font-mono-tabular text-xl text-sky-300 font-medium">
            {wallet.currency === '—' ? '—' : `${Number(wallet.reserved_balance).toLocaleString()} ${wallet.currency}`}
          </div>
          <div className="text-[11px] text-[#B4B2C8]">Held safely while transferring</div>
        </NeoCard>
        <NeoCard className="p-5 space-y-1">
          <div className="text-[11px] text-[#9E9CB5]">Pending mission payments</div>
          <div className="font-mono-tabular text-xl text-sky-300 font-medium">
            {wallet.currency === '—' ? '—' : `${Number(wallet.pending_balance).toLocaleString()} ${wallet.currency}`}
          </div>
          <div className="text-[11px] text-[#B4B2C8]">Scheduled or processing</div>
        </NeoCard>
        <NeoCard className="p-5 space-y-1">
          <div className="text-[11px] text-[#9E9CB5]">Total mission payments received</div>
          <div className="font-mono-tabular text-xl text-white font-medium">
            {wallet.currency === '—' ? '—' : `${Number(wallet.total_mission_earnings_settled).toLocaleString()} ${wallet.currency}`}
          </div>
          <div className="text-[11px] text-[#B4B2C8]">Confirmed mission earnings</div>
        </NeoCard>
      </div>

      {/* 1. Company Financial Verification */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-300" />
              <span>1. Company Financial Verification</span>
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
              Separate from aviation approvals · Reviewed by our financial verification partner
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <AuthoritativeStateText status={kyc.status} />
            {canKyc && kycVerified && (
              <LiquidGlassButton mode="blue" size="xs" onClick={onRefreshCompliance}>
                <RefreshCw className="w-3 h-3" />
                <span>Update verification</span>
              </LiquidGlassButton>
            )}
            {kycInReview && (
              <LiquidGlassButton
                mode="emerald"
                size="xs"
                onClick={() => onSimulateWebhook('OFIC_PROVIDER_VERIFY_KYC', kyc.data.id)}
              >
                Simulate Verification Complete
              </LiquidGlassButton>
            )}
          </div>
        </div>

        <NeoInset className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div>
              <span className="text-[#9E9CB5]">Company name:</span>{' '}
              <span className="text-white">{kyc.data.legal_entity_name}</span>
            </div>
            <div>
              <span className="text-[#9E9CB5]">Registration number:</span>{' '}
              <span className="font-mono-tabular text-white">{kyc.data.registration_number}</span>
            </div>
            <div>
              <span className="text-[#9E9CB5]">Reference:</span>{' '}
              <span className="font-mono-tabular text-sky-300">
                {kyc.data.provider_reference || 'Assigned on submission'}
              </span>
            </div>
          </div>

          <div className="text-xs text-[#B4B2C8]">
            {kycVerified
              ? 'Your verification is complete. You can now apply for a financial account below.'
              : kycInReview
              ? 'Your company financial details have been submitted and are being reviewed.'
              : 'Add your company directors or owners, confirm your source of revenue, and submit for review.'}
          </div>

          {/* Owners & Directors */}
          <div className="pt-2 border-t border-white/10 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[#9E9CB5]">
                Company owners &amp; directors ({kyc.data.parties.length})
              </span>
              {kyc.permitted_actions.includes('ADD_KYC_PARTY') && canKyc && (
                <LiquidGlassButton
                  mode="blue"
                  size="xs"
                  onClick={() => setShowAddParty((v) => !v)}
                >
                  <UserPlus className="w-3 h-3" />
                  <span>Add owner or director</span>
                </LiquidGlassButton>
              )}
            </div>

            {showAddParty && (
              <div className="grid grid-cols-1 sm:grid-cols-5 gap-2 pt-1">
                <select
                  value={partyType}
                  onChange={(e) => setPartyType(e.target.value)}
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                >
                  <option value="BENEFICIAL_OWNER">Beneficial owner</option>
                  <option value="DIRECTOR">Company director</option>
                  <option value="AUTHORIZED_SIGNATORY">Authorised signatory</option>
                </select>
                <input
                  value={partyName}
                  onChange={(e) => setPartyName(e.target.value)}
                  placeholder="Full legal name"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
                <input
                  type="number"
                  value={partyOwnership}
                  onChange={(e) => setPartyOwnership(e.target.value)}
                  placeholder="Ownership %"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                />
                <input
                  value={partyNationality}
                  onChange={(e) => setPartyNationality(e.target.value)}
                  maxLength={2}
                  placeholder="Country"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase"
                />
                <input type="date" value={partyDateOfBirth} onChange={(e) => setPartyDateOfBirth(e.target.value)}
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                <input value={partyResidence} onChange={(e) => setPartyResidence(e.target.value.toUpperCase())} maxLength={2}
                  placeholder="Residence country" className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase" />
                <input value={partyControlBasis} onChange={(e) => setPartyControlBasis(e.target.value)}
                  placeholder="Control basis" className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                <LiquidGlassButton
                  mode="blue"
                  size="xs"
                  onClick={async () => {
                    if (!partyName.trim() || !partyDateOfBirth || !/^[A-Z]{2}$/.test(partyResidence)) return;
                    await onAddKycParty(kyc.data.id, {
                      party_type: partyType,
                      full_name: partyName.trim(),
                      date_of_birth: partyDateOfBirth,
                      ownership_percentage: Number(partyOwnership) || 0,
                      nationality_code: partyNationality.toUpperCase() || 'NG',
                      residence_country_code: partyResidence.toUpperCase(),
                      control_basis: partyControlBasis.trim(),
                    });
                    setPartyName(''); setPartyDateOfBirth('');
                    setShowAddParty(false);
                  }}
                >
                  Save person
                </LiquidGlassButton>
              </div>
            )}

            {kyc.data.parties.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {kyc.data.parties.map((p) => (
                  <div
                    key={p.id}
                    className="bg-[#09090D]/70 border border-white/10 rounded-xl px-3 py-2 text-xs flex items-center justify-between gap-2"
                  >
                    <div>
                      <div className="text-white">{p.full_name}</div>
                      <div className="text-[11px] text-[#9E9CB5]">
                        {p.party_type.replace(/_/g, ' ').toLowerCase()} · {p.nationality_code}
                      </div>
                    </div>
                    <span className="font-mono-tabular text-sky-300">{p.ownership_percentage}%</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {kyc.permitted_actions.length > 0 && (
            <div className="pt-3 border-t border-white/10 grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                value={sourceOfFunds}
                onChange={(e) => setSourceOfFunds(e.target.value)}
                placeholder="Primary source of revenue"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <div className="flex flex-col gap-2">
                <input value={jurisdictionCode} onChange={(e) => setJurisdictionCode(e.target.value.toUpperCase())}
                  maxLength={2} placeholder="Country code" className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase" />
                <select value={evidenceType} onChange={(e) => setEvidenceType(e.target.value)}
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                  <option value="CORPORATE_REGISTRATION">Corporate registration</option>
                  <option value="PROOF_OF_ADDRESS">Registered address proof</option>
                  <option value="DIRECTOR_IDENTITY">Director identity</option>
                  <option value="BENEFICIAL_OWNERSHIP">Beneficial ownership</option>
                  <option value="BOARD_RESOLUTION">Board resolution / signatory authority</option>
                  <option value="SOURCE_OF_FUNDS">Source of funds</option>
                </select>
                <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer flex items-center justify-between gap-2">
                  <span className="truncate">{evidenceFile ? evidenceFile.name : 'Choose private evidence file (PDF or image, max 20 MB)'}</span>
                  <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                  <input type="file" className="hidden" accept="application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                    onChange={(e) => setEvidenceFile(e.target.files?.[0] || null)} />
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                {kyc.permitted_actions.includes('SUBMIT_KYC_APPLICATION') && (
                  <LiquidGlassButton
                    mode={canKyc ? 'blue' : 'locked'}
                    disabled={!canKyc}
                    onClick={() =>
                      onSubmitKycToProvider(kyc.data.id, {
                        source_of_funds: sourceOfFunds,
                        jurisdiction_code: jurisdictionCode.toUpperCase(),
                      })
                    }
                  >
                    Submit for verification
                  </LiquidGlassButton>
                )}
                {kyc.permitted_actions.includes('SUBMIT_KYC_EVIDENCE') && (
                  <LiquidGlassButton
                    mode={canKyc ? 'blue' : 'locked'}
                    disabled={!canKyc || !evidenceFile}
                    onClick={() => {
                      if (!evidenceFile) return;
                      const formData = new FormData();
                      formData.append('file', evidenceFile);
                      formData.append('evidence_type', evidenceType);
                      formData.append('issuer_country_code', jurisdictionCode.toUpperCase());
                      void onSubmitKycEvidence(kyc.data.id, formData).then(() => setEvidenceFile(null));
                    }}
                  >
                    Attach document
                  </LiquidGlassButton>
                )}
              </div>
            </div>
          )}

          {kyc.data.evidence_refs.length > 0 && (
            <div className="flex flex-wrap gap-3 text-[11px] text-[#9E9CB5] pt-1">
              <span>Attached files:</span>
              {kyc.data.evidence_refs.map((ref, idx) => (
                <span key={idx} className="text-slate-300">
                  {ref}
                </span>
              ))}
            </div>
          )}
        </NeoInset>
      </NeoCard>

      {/* 2. Financial Account Application */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white flex items-center gap-2">
              <Building2 className="w-4 h-4 text-sky-300" />
              <span>2. Financial Account Application</span>
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
              Your account is ready only after the financial provider confirms issuance.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={activeProduct?.product_id || ''}
              onChange={(e) => setSelectedProductId(e.target.value)}
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              {products.map((p) => (
                <option key={p.product_id} value={p.product_id}>
                  {p.provider_name} · {p.currency_code} ({p.network})
                </option>
              ))}
            </select>
            <LiquidGlassButton
              mode={kycVerified && canDva && activeProduct ? 'blue' : 'locked'}
              disabled={!kycVerified || !canDva || !activeProduct}
              onClick={() => {
                if (!activeProduct) return;
                onApplyDva({
                  product_id: activeProduct.product_id,
                  account_kind: activeProduct.account_kind,
                  currency_code: activeProduct.currency_code,
                  network: activeProduct.network,
                });
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{kycVerified ? 'Apply for account' : 'Complete verification first'}</span>
            </LiquidGlassButton>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {accounts.length === 0 ? (
            <NeoInset className="text-xs text-[#9E9CB5] md:col-span-2">
              No financial account applications yet. Complete company financial verification above to apply.
            </NeoInset>
          ) : (
            accounts.map((env) => {
              const acc = env.data;
              const isIssued = ['ISSUED', 'ACTIVE'].includes(env.status);
              return (
                <NeoInset key={acc.id} className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-white">
                      {acc.provider_name} · {acc.currency_code}
                    </span>
                    <AuthoritativeStateText status={env.status} />
                  </div>
                  <div className="font-mono-tabular text-xs text-emerald-300">
                    {acc.issued_account_number_masked ||
                      (isIssued
                        ? 'Your financial account is ready.'
                        : 'Your account application is being processed.')}
                  </div>
                  {acc.manual_provisioning && ['SUBMITTED','PROVIDER_REVIEW','APPROVED'].includes(env.status) && (
                    <div className="text-[10px] text-amber-200">Awaiting manual provider provisioning by 15D Finance Ops. No account number is issued yet.</div>
                  )}
                </NeoInset>
              );
            })
          )}
        </div>
      </NeoCard>

      {/* 3. Bank & Payment Destinations */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white flex items-center gap-2">
              <Landmark className="w-4 h-4 text-sky-300" />
              <span>Bank &amp; Payment Destinations</span>
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
Add local bank, SWIFT wire or stablecoin receiving details. Every new destination is manually reviewed before it can receive a withdrawal.
            </p>
          </div>
          <LiquidGlassButton
            mode={canEditDest ? 'blue' : 'locked'}
            disabled={!canEditDest}
            onClick={() => setShowNewDest((v) => !v)}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add payment account</span>
          </LiquidGlassButton>
        </div>

        {showNewDest && (
          <NeoInset className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <select value={destType} onChange={(e) => {
                  const next = e.target.value as 'BANK_ACCOUNT' | 'STABLECOIN_DVA';
                  setDestType(next);
                  setDestCurrency(next === 'BANK_ACCOUNT' ? 'NGN' : 'USDC');
                  setTransferRail(next === 'BANK_ACCOUNT' ? 'LOCAL' : 'SWIFT_WIRE');
                }}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                <option value="BANK_ACCOUNT">Bank beneficiary account</option>
                <option value="STABLECOIN_DVA">Stablecoin receiving wallet</option>
              </select>
              <input value={destLabel} onChange={(e) => setDestLabel(e.target.value)} placeholder="Account nickname (optional)"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
              <input value={destBeneficiary} onChange={(e) => setDestBeneficiary(e.target.value)} placeholder="Beneficiary / account holder name"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
              <input value={destCountry} onChange={(e) => setDestCountry(e.target.value.toUpperCase())} maxLength={2} placeholder="Country code (e.g. NG)"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
              {destType === 'BANK_ACCOUNT' ? (
                <>
                  <select value={destCurrency} onChange={(e) => {
                    const next = e.target.value;
                    setDestCurrency(next);
                    setTransferRail(next === 'NGN' ? 'LOCAL' : 'SWIFT_WIRE');
                  }} className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                    <option value="NGN">NGN — Nigerian Naira</option>
                    <option value="USD">USD — US Dollar</option>
                  </select>
                  <select value={transferRail} onChange={(e) => setTransferRail(e.target.value as 'LOCAL' | 'SWIFT_WIRE')}
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                    <option value="LOCAL">Local bank transfer</option>
                    <option value="SWIFT_WIRE">International SWIFT wire</option>
                  </select>
                  <input value={bankName} onChange={(e) => setBankName(e.target.value)} placeholder="Bank name"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                  <input value={bankCode} onChange={(e) => setBankCode(e.target.value)} placeholder="Bank code (required for NGN)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                  <input value={accountNumber} onChange={(e) => setAccountNumber(e.target.value.replace(/\s/g,''))} placeholder="Account number"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                  <input value={swiftBic} onChange={(e) => setSwiftBic(e.target.value.toUpperCase())} placeholder="SWIFT / BIC (required for wire)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                  <input value={iban} onChange={(e) => setIban(e.target.value.toUpperCase())} placeholder="IBAN (if applicable)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                  <input value={bankAddress} onChange={(e) => setBankAddress(e.target.value)} placeholder="Bank address (required for wire)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                  <input value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder="Branch (optional)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                  <input value={routingNumber} onChange={(e) => setRoutingNumber(e.target.value)} placeholder="Routing / sort code (if applicable)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                </>
              ) : (
                <>
                  <select value={destCurrency} onChange={(e) => setDestCurrency(e.target.value)}
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                    <option value="USDC">USDC</option>
                    <option value="USDT">USDT</option>
                  </select>
                  <input value={networkName} onChange={(e) => setNetworkName(e.target.value)} placeholder="Blockchain network (e.g. Ethereum, Base)"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
                  <input value={walletAddress} onChange={(e) => setWalletAddress(e.target.value.trim())} placeholder="Receiving wallet address"
                    className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-[10px] text-[#9E9CB5] max-w-2xl">
                Bank account numbers, IBAN and routing details are encrypted before storage. New bank and wallet destinations remain pending until 15D Finance Ops completes manual verification. Stablecoin networks are not enabled for transfers merely because an address is submitted.
              </p>
              <LiquidGlassButton mode="blue"
                disabled={!destBeneficiary.trim() || !/^[A-Z]{2}$/.test(destCountry)
                  || (destType === 'BANK_ACCOUNT' && (!bankName.trim() || !/^\d{6,34}$/.test(accountNumber)
                    || (destCurrency === 'NGN' && (!/^\d{10}$/.test(accountNumber) || !bankCode.trim()))
                    || (transferRail === 'SWIFT_WIRE' && (!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swiftBic) || !bankAddress.trim()))))
                  || (destType === 'STABLECOIN_DVA' && (!networkName.trim() || !walletAddress.trim()))}
                onClick={async () => {
                  await onRegisterDestination({
                    destination_type: destType,
                    label: destLabel,
                    currency: destCurrency,
                    asset: destCurrency,
                    beneficiary_name: destBeneficiary,
                    jurisdiction_code: destCountry,
                    transfer_rail: transferRail,
                    bank_name: bankName,
                    bank_code: bankCode,
                    account_number: accountNumber,
                    swift_bic: swiftBic,
                    iban,
                    bank_address: bankAddress,
                    branch_name: branchName,
                    routing_number: routingNumber,
                    wallet_address: walletAddress,
                    network_name: networkName,
                  });
                  setShowNewDest(false);
                  setAccountNumber(''); setIban(''); setWalletAddress('');
                }}>
                Save securely for manual review
              </LiquidGlassButton>
            </div>
          </NeoInset>
        )}

        <div className="space-y-3">
          {destinations.map((env) => {
            const d = env.data;
            return (
              <NeoInset
                key={d.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div>
                  <div className="text-sm text-white">
                    {d.label}{' '}
                    <span className="font-mono-tabular text-xs text-sky-300 ml-2">
                      {d.account_identifier_masked}
                    </span>
                  </div>
                  <div className="text-xs text-[#9E9CB5] mt-0.5">
                    {d.currency} ({d.network}) · Account holder: {d.beneficiary_name}
                    {d.bank_name ? ` · ${d.bank_name}` : ''}{d.transfer_rail ? ` · ${d.transfer_rail.replace('_',' ')}` : ''}{d.swift_bic ? ` · SWIFT ${d.swift_bic}` : ''}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <AuthoritativeStateText status={env.status} />
                  {env.permitted_actions.includes('INITIATE_DESTINATION_VERIFICATION') && (
                    <LiquidGlassButton
                      mode="blue"
                      size="xs"
                      onClick={() => onVerifyDestination(d.id)}
                    >
                      Submit for manual review
                    </LiquidGlassButton>
                  )}
                  {d.review_requested && <span className="text-[10px] text-amber-200">Awaiting 15D Finance Ops review</span>}
                </div>
              </NeoInset>
            );
          })}
        </div>
      </NeoCard>

      {/* 4. Mission Payments vs Withdrawals */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <NeoCard className="space-y-4">
          <div>
            <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
              <Wallet className="w-4 h-4 text-sky-300" />
              <span>Mission Payments</span>
            </h3>
            <p className="text-[11px] text-[#9E9CB5] mt-0.5">
              Payments owed or settled for completed missions
            </p>
          </div>

          {missionPayouts.length === 0 ? (
            <NeoInset className="text-xs text-[#9E9CB5]">No mission payments recorded yet.</NeoInset>
          ) : (
            <div className="space-y-3">
              {missionPayouts.map((mp) => (
                <NeoInset key={mp.id} className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-display-syncopate text-xs text-white">
                      {mp.mission_reference}
                    </span>
                    <AuthoritativeStateText status={mp.status} />
                  </div>
                  <div className="font-mono-tabular text-xs text-[#B4B2C8]">
                    Mission fee ${Number(mp.gross_amount).toLocaleString()} − Deductions $
                    {Number(mp.deductions_amount).toLocaleString()} ={' '}
                    <span className="text-emerald-300">
                      Net payout ${Number(mp.payable_amount).toLocaleString()} {mp.currency}
                    </span>
                  </div>
                  <div className="text-[11px] text-[#9E9CB5]">
                    {mp.status === 'SETTLED'
                      ? 'Your payment has been confirmed and added to your available balance.'
                      : 'Your payment is being processed.'}
                  </div>
                </NeoInset>
              ))}
            </div>
          )}
        </NeoCard>

        <NeoCard className="space-y-4">
          <div>
            <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
              <ArrowDownToLine className="w-4 h-4 text-emerald-300" />
              <span>Withdrawals</span>
            </h3>
            <p className="text-[11px] text-[#9E9CB5] mt-0.5">
              Request a transfer from your available balance to a verified payout destination
            </p>
          </div>

          <NeoInset className="space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <select
                value={selectedDest?.data.id || ''}
                onChange={(e) => setWdDestId(e.target.value)}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              >
                {verifiedDestinations.length === 0 ? (
                  <option value="">Complete manual verification first</option>
                ) : (
                  verifiedDestinations.map((d) => (
                    <option key={d.data.id} value={d.data.id}>
                      {d.data.label} ({d.data.account_identifier_masked})
                    </option>
                  ))
                )}
              </select>
              <input
                type="number"
                step="0.01"
                value={wdAmount}
                onChange={(e) => setWdAmount(e.target.value)}
                placeholder="Amount"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
              />
              <LiquidGlassButton
                mode={canWithdraw && kycVerified && Boolean(selectedDest) ? 'emerald' : 'locked'}
                disabled={!canWithdraw || !kycVerified || !selectedDest}
                onClick={() => {
                  if (!selectedDest) return;
                  onRequestWithdrawal({
                    destination_id: selectedDest.data.id,
                    amount: Number(wdAmount || 0).toFixed(2),
                    currency: selectedDest.data.currency,
                    idempotency_key: `wd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    description: wdDesc,
                  });
                }}
              >
                Request withdrawal
              </LiquidGlassButton>
            </div>
            <input
              value={wdDesc}
              onChange={(e) => setWdDesc(e.target.value)}
              placeholder="Reference note"
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white"
            />
          </NeoInset>

          {withdrawals.length === 0 ? (
            <NeoInset className="text-xs text-[#9E9CB5]">No withdrawal requests yet.</NeoInset>
          ) : (
            <div className="space-y-3">
              {withdrawals.map((env) => {
                const w = env.data;
                const statusCopy =
                  env.status === 'SETTLED'
                    ? 'Your withdrawal has been completed.'
                    : ['RECONCILIATION_REQUIRED', 'UNKNOWN_PROVIDER_OUTCOME'].includes(env.status)
                    ? 'We are checking the payment status with our payment partner.'
                    : env.status === 'CANCELLED'
                    ? 'Your withdrawal request was cancelled and returned to your available balance.'
                    : 'Your withdrawal is being processed.';

                return (
                  <NeoInset key={w.id} className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono-tabular text-xs text-white">
                        ${Number(w.amount).toLocaleString()} {w.currency}
                      </span>
                      <AuthoritativeStateText status={env.status} />
                    </div>
                    <div className="text-xs text-[#B4B2C8]">{statusCopy}</div>
                    <div className="flex flex-wrap gap-2">
                      {env.permitted_actions.includes('CANCEL_WITHDRAWAL') && (
                        <LiquidGlassButton
                          mode="crimson"
                          size="xs"
                          onClick={() => onCancelWithdrawal(w.id)}
                        >
                          Cancel request
                        </LiquidGlassButton>
                      )}
                      {['RESERVED', 'RECONCILIATION_REQUIRED', 'UNKNOWN_PROVIDER_OUTCOME'].includes(
                        env.status,
                      ) && (
                        <>
                          <LiquidGlassButton
                            mode="emerald"
                            size="xs"
                            onClick={() => onSimulateWebhook('WITHDRAWAL_PROVIDER_SETTLE', w.id)}
                          >
                            Simulate Transfer Completed
                          </LiquidGlassButton>
                          {env.status === 'RESERVED' && (
                            <LiquidGlassButton
                              mode="amber"
                              size="xs"
                              onClick={() =>
                                onSimulateWebhook('WITHDRAWAL_PROVIDER_TIMEOUT', w.id)
                              }
                            >
                              Simulate Checking Delay
                            </LiquidGlassButton>
                          )}
                        </>
                      )}
                    </div>
                  </NeoInset>
                );
              })}
            </div>
          )}
        </NeoCard>
      </div>

      {/* 5. Financial History */}
      <NeoCard className="space-y-3">
        <h3 className="font-display-syncopate text-xs text-white">Transaction History</h3>
        {ledger.length === 0 ? (
          <NeoInset className="text-xs text-[#9E9CB5]">No financial transactions recorded yet.</NeoInset>
        ) : (
          <div className="space-y-2">
            {ledger.map((entry) => {
              const num = Number(entry.amount);
              const dirPrefix =
                entry.direction === 'CREDIT' ? '+' : entry.direction === 'DEBIT' ? '−' : 'Reserved ';
              const dirClass =
                entry.direction === 'CREDIT'
                  ? 'text-emerald-300'
                  : entry.direction === 'DEBIT'
                  ? 'text-amber-300'
                  : 'text-sky-300';
              return (
                <NeoInset
                  key={entry.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <span className="text-slate-200">
                    {friendlyBackendMessage(entry.description)}
                  </span>
                  <div className="flex items-center gap-4 shrink-0 font-mono-tabular">
                    <span className={dirClass}>
                      {dirPrefix}${num.toLocaleString()} {entry.currency}
                    </span>
                    <span className="text-[11px] text-[#9E9CB5]">
                      {new Date(entry.created_at).toLocaleDateString()}
                    </span>
                  </div>
                </NeoInset>
              );
            })}
          </div>
        )}
      </NeoCard>
    </div>
  );
};
