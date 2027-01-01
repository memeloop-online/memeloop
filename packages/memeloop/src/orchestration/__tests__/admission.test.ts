import { describe, expect, it } from 'vitest';

import { buildLayeredPermissions } from '../../loopAPI/agent-tool-loop/toolUseGate.js';
import { checkPermission } from '../../permission/index.js';
import { createSecurityProfileManifest } from '../resources.js';
import { defaultAdmissionPolicyForTrustClass, defaultPermissionActionForTrustClass, resolveAdmissionPolicy } from '../security/admission.js';

describe('tool admission policy', () => {
  it('maps trust classes to default admission postures', () => {
    expect(defaultAdmissionPolicyForTrustClass('trusted').defaultAction).toBe('allow');
    expect(defaultAdmissionPolicyForTrustClass('restricted').defaultAction).toBe('deny');
    expect(defaultAdmissionPolicyForTrustClass('quarantine').defaultAction).toBe('deny');
  });

  it('maps trust classes to model-facing implied permission defaults', () => {
    expect(defaultPermissionActionForTrustClass('trusted')).toBe('allow');
    expect(defaultPermissionActionForTrustClass(undefined)).toBe('allow');
    expect(defaultPermissionActionForTrustClass('restricted')).toBe('deny');
    expect(defaultPermissionActionForTrustClass('quarantine')).toBe('deny');
  });
});

describe('resolveAdmissionPolicy from SecurityProfile', () => {
  it('falls back to the trust-class default when no profile is given', () => {
    expect(resolveAdmissionPolicy(undefined, 'restricted').defaultAction).toBe('deny');
    expect(resolveAdmissionPolicy(undefined, 'trusted').defaultAction).toBe('allow');
  });

  it('forces deny default for restricted/quarantine even when the profile says allow', () => {
    const profile = {
      spec: {
        trustClass: 'quarantine' as const,
        toolAdmission: { defaultAction: 'allow' as const, rules: [] },
      },
    };
    expect(resolveAdmissionPolicy(profile, 'quarantine').defaultAction).toBe('deny');
    expect(resolveAdmissionPolicy(profile, 'restricted').defaultAction).toBe('deny');
  });

  it('preserves explicit profile rules with a deny default on quarantine nodes', () => {
    const profile = {
      spec: {
        trustClass: 'quarantine' as const,
        toolAdmission: {
          defaultAction: 'deny' as const,
          rules: [{ toolPattern: 'asset.scan', action: 'allow' as const, reason: 'read-only inventory' }],
        },
      },
    };
    const policy = resolveAdmissionPolicy(profile, 'quarantine');
    expect(policy.rules).toEqual(profile.spec.toolAdmission.rules);
    expect(policy.defaultAction).toBe('deny');
  });

  it('honors the profile default for trusted nodes', () => {
    const profile = {
      spec: {
        trustClass: 'trusted' as const,
        toolAdmission: { defaultAction: 'require-approval' as const, rules: [] },
      },
    };
    expect(resolveAdmissionPolicy(profile, 'trusted').defaultAction).toBe('require-approval');
  });

  it('builds SecurityProfile manifests with the canonical apiVersion and kind', () => {
    const manifest = createSecurityProfileManifest('quarantine-remediate', {
      trustClass: 'quarantine',
      toolAdmission: { defaultAction: 'deny', rules: [] },
      modelPolicy: { allowedModelClasses: ['local-qwen'], maxInputClassification: 'internal' },
    });
    expect(manifest.apiVersion).toBe('security.memeloop.io/v1alpha1');
    expect(manifest.kind).toBe('SecurityProfile');
    expect(manifest.spec.modelPolicy?.maxInputClassification).toBe('internal');
  });
});

describe('model-facing permission layer defaults by trust class', () => {
  it('quarantine workers default to deny when no wildcard rule exists', () => {
    const merged = buildLayeredPermissions({ trustClass: 'quarantine' }, 'agent-1');
    expect(checkPermission('any-tool', merged)).toBe('deny');
  });

  it('restricted workers default to deny when no wildcard rule exists', () => {
    const merged = buildLayeredPermissions({ trustClass: 'restricted' }, 'agent-1');
    expect(checkPermission('any-tool', merged)).toBe('deny');
  });

  it('trusted workers keep the historical allow default', () => {
    const merged = buildLayeredPermissions({ trustClass: 'trusted' }, 'agent-1');
    expect(checkPermission('any-tool', merged)).toBe('allow');
  });

  it('explicit wildcard rules override the trust-class implied default', () => {
    const merged = buildLayeredPermissions(
      { trustClass: 'quarantine', toolPermissions: { default: 'allow' } },
      'agent-1',
    );
    expect(checkPermission('any-tool', merged)).toBe('allow');
  });
});
