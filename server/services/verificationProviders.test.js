import { describe, expect, test } from 'bun:test';
import { launchVerificationProvider } from './verificationProviders.ts';

describe('provider capability isolation', () => {
  const dojah = { provider_code: 'DOJAH', adapter_key: 'DOJAH_EASYONBOARD' };

  test('launches EasyOnboard only for identity-document verification', () => {
    const result=launchVerificationProvider(dojah,{
      referenceId:'15DW-ABC123',
      capabilityCode:'IDENTITY_DOCUMENT_VERIFICATION',
      dojahWidgetUrlTemplate:'https://identity.dojah.io/?widget_type=onboard&widget_id=123',
    });
    expect(result.ready).toBe(true);
    expect(result.providerReference).toBe('15DW-ABC123');
    expect(result.sessionReference).toBe('DOJAH_EASYONBOARD');
  });

  test('does not route AML, sanctions, PEP, business verification or biometric-only cases through the KYC widget', () => {
    for(const capabilityCode of [
      'AML_SCREENING','SANCTIONS_SCREENING','PEP_SCREENING',
      'BUSINESS_VERIFICATION','LIVENESS','FACE_MATCH',
    ]){
      expect(launchVerificationProvider(dojah,{
        referenceId:'15DW-ABC123',
        capabilityCode,
        dojahWidgetUrlTemplate:'https://identity.dojah.io/?widget_type=onboard&widget_id=123',
      }).ready).toBe(false);
    }
  });

  test('does not invent a launch URL when the widget template is missing', () => {
    const result=launchVerificationProvider(dojah,{
      referenceId:'15DW-ABC123',
      capabilityCode:'IDENTITY_DOCUMENT_VERIFICATION',
    });
    expect(result.ready).toBe(false);
    expect(result.launchUrl).toBeNull();
  });
});
