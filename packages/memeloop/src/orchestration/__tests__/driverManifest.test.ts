import { describe, expect, it } from 'vitest';

import {
  createDriverManifestManifest,
  DRIVER_MANIFEST_API_VERSION,
  DRIVER_MANIFEST_KIND,
  type DriverManifestResource,
  isDriverManifest,
  isDriverManifestAdmitted,
} from '../resources.js';

const PACKAGE_DIGEST = `sha256:${'1'.repeat(64)}`;
const CONFIGURATION_DIGEST = `sha256:${'2'.repeat(64)}`;
const FIXTURE_DIGEST = `sha256:${'3'.repeat(64)}`;
const admission = {
  packageDigest: PACKAGE_DIGEST,
  configurationDigest: CONFIGURATION_DIGEST,
  fixtureDigest: FIXTURE_DIGEST,
};

describe('DriverManifest resource', () => {
  it('builds a manifest and guards the resource shape', () => {
    const manifest = createDriverManifestManifest('remote-model', {
      driverType: 'model-provider',
      version: '1.0.0',
      execution: { location: 'external', transport: 'http' },
      supportedTrustClasses: ['trusted'],
      resourceKinds: ['ModelEndpoint'],
      capabilities: { maxConcurrency: 32 },
      downgradeBehavior: 'reject',
      requiredHostPrivileges: ['network-access'],
      isolation: { boundary: 'external', threatAssumptions: ['provider is trusted'] },
      configuration: { schemaRef: 'memeloop://schemas/test/v1', secretRefs: ['tokenRef'] },
      health: { mode: 'method' },
      lifecycle: { discoverable: true, hotReload: false, gracefulShutdown: true },
      conformance: {
        suiteVersion: 'v1',
        status: 'passed',
        passedAt: '2026-07-26T00:00:00.000Z',
        ...admission,
        verifiedBy: 'verifier/conformance',
        attestation: 'signed-fixture-evidence',
        testsPassed: 12,
      },
      supportsCancellation: true,
      supportsBackpressure: false,
      supportsAdoption: false,
      supportsFencing: false,
    });

    expect(manifest.apiVersion).toBe(DRIVER_MANIFEST_API_VERSION);
    expect(manifest.kind).toBe(DRIVER_MANIFEST_KIND);
    expect(manifest.metadata.name).toBe('remote-model');
    expect(manifest.spec.resourceKinds).toEqual(['ModelEndpoint']);

    expect(isDriverManifest(manifest)).toBe(true);
    expect(isDriverManifest({ apiVersion: DRIVER_MANIFEST_API_VERSION, kind: 'Other' })).toBe(false);
    expect(isDriverManifest({ apiVersion: 'v1', kind: DRIVER_MANIFEST_KIND })).toBe(false);
  });

  it('admits only a Ready manifest with passing conformance evidence', () => {
    const manifest = createDriverManifestManifest('network', {
      driverType: 'network',
      version: '1.0.0',
      execution: { location: 'node', transport: 'in-process' },
      supportedTrustClasses: ['trusted', 'restricted'],
      resourceKinds: ['NetworkAttachment'],
      capabilities: { egress: true },
      downgradeBehavior: 'reject',
      requiredHostPrivileges: [],
      isolation: { boundary: 'process', threatAssumptions: [] },
      configuration: { schemaRef: 'memeloop://schemas/test/v1', secretRefs: [] },
      health: { mode: 'method' },
      lifecycle: { discoverable: true, hotReload: false, gracefulShutdown: true },
      conformance: { suiteVersion: 'v1', status: 'not-run' },
      supportsCancellation: false,
      supportsBackpressure: false,
      supportsAdoption: true,
      supportsFencing: true,
    });
    const resource = {
      ...manifest,
      metadata: {
        ...manifest.metadata,
        name: manifest.metadata.name ?? 'network',
        uid: 'manifest-1',
        generation: 1,
        resourceVersion: '1',
        creationTimestamp: '2026-07-26T00:00:00.000Z',
      },
      status: { phase: 'Ready' as const },
    } satisfies DriverManifestResource;

    expect(isDriverManifestAdmitted(resource, admission)).toBe(false);
    expect(isDriverManifestAdmitted({
      ...resource,
      spec: {
        ...resource.spec,
        conformance: {
          suiteVersion: 'v1',
          status: 'passed',
          passedAt: '2026-07-26T00:00:00.000Z',
          ...admission,
          verifiedBy: 'verifier/conformance',
          attestation: 'signed-fixture-evidence',
          testsPassed: 12,
        },
      },
    }, admission)).toBe(true);
    expect(isDriverManifestAdmitted({
      ...resource,
      status: { phase: 'Pending' },
      spec: {
        ...resource.spec,
        conformance: {
          suiteVersion: 'v1',
          status: 'passed',
          passedAt: '2026-07-26T00:00:00.000Z',
          ...admission,
          verifiedBy: 'verifier/conformance',
          attestation: 'signed-fixture-evidence',
          testsPassed: 12,
        },
      },
    }, admission)).toBe(false);
  });

  it('rejects package, configuration and fixture drift despite a Ready passed self-report', () => {
    const manifest = createDriverManifestManifest('external', {
      driverType: 'loop-runtime',
      version: '1.0.0',
      execution: { location: 'external', transport: 'http' },
      supportedTrustClasses: ['restricted'],
      resourceKinds: ['AgentWorkload'],
      capabilities: {},
      downgradeBehavior: 'reject',
      requiredHostPrivileges: [],
      isolation: { boundary: 'external', threatAssumptions: [] },
      configuration: { schemaRef: 'memeloop://schemas/test/v1', secretRefs: [] },
      health: { mode: 'method' },
      lifecycle: { discoverable: true, hotReload: false, gracefulShutdown: true },
      conformance: {
        suiteVersion: 'v1',
        status: 'passed',
        passedAt: '2026-07-26T00:00:00.000Z',
        ...admission,
        verifiedBy: 'verifier/conformance',
        attestation: 'a malicious driver cannot make this trusted',
        testsPassed: 1,
      },
      supportsCancellation: true,
      supportsBackpressure: false,
      supportsAdoption: true,
      supportsFencing: false,
    });
    const resource = {
      ...manifest,
      metadata: {
        name: 'external',
        uid: 'driver-external',
        generation: 1,
        resourceVersion: '1',
        creationTimestamp: '2026-07-26T00:00:00.000Z',
      },
      status: { phase: 'Ready' as const },
    } satisfies DriverManifestResource;
    expect(isDriverManifestAdmitted(resource, {
      ...admission,
      packageDigest: `sha256:${'4'.repeat(64)}`,
    })).toBe(false);
    expect(isDriverManifestAdmitted(resource, {
      ...admission,
      configurationDigest: `sha256:${'5'.repeat(64)}`,
    })).toBe(false);
    expect(isDriverManifestAdmitted(resource, {
      ...admission,
      fixtureDigest: `sha256:${'6'.repeat(64)}`,
    })).toBe(false);
  });
});
