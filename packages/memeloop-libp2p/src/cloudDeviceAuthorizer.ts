import {
  ARTIFACT_STREAM_PROTOCOL,
  DEVICE_MODEL_PROTOCOL,
  type DeviceAuthorizer,
  deviceConnectionGrantAllowsProtocol,
  type MemeLoopProtocol,
  type TrustedDeviceRecord,
} from 'memeloop/device-network/portable';

import { WIKI_GIT_PROTOCOL } from './network/wikiGit.js';
import { verifyDeviceConnectionGrant } from './portableLibp2pDeviceNetworkService.js';

export interface CloudDeviceAuthorizerOptions {
  localPeerId: string;
  grantVerificationPublicKeyMultibase: string;
  getTrustedDevice?: (peerId: string) => TrustedDeviceRecord | undefined;
  allowPairingProtocol?: boolean;
  now?: () => number;
}

const PAIRING_PROTOCOL: MemeLoopProtocol = '/memeloop/pairing/2.0.0';

export class CloudDeviceAuthorizer implements DeviceAuthorizer {
  private readonly allowPairingProtocol: boolean;

  constructor(private readonly options: CloudDeviceAuthorizerOptions) {
    this.allowPairingProtocol = options.allowPairingProtocol ?? true;
  }

  public async canOpenProtocol(input: Parameters<DeviceAuthorizer['canOpenProtocol']>[0]): Promise<boolean> {
    const record = this.options.getTrustedDevice?.(input.remotePeerId);
    if (record?.revokedAt !== undefined) {
      return this.allowPairingProtocol && input.protocol === PAIRING_PROTOCOL && record.trustMode === 'local-pairing' && record.locallyUnpaired === true;
    }
    if (input.protocol === PAIRING_PROTOCOL) return this.allowPairingProtocol;
    // A local pairing is an explicit, device-to-device trust decision and may
    // authorize business protocols without involving Cloud. A cloud-account
    // directory record is only discovery metadata: it must never outlive or
    // replace the short-lived signed grant used for each connection.
    if (record?.trustMode === 'local-pairing') return true;
    if (input.protocol === DEVICE_MODEL_PROTOCOL || input.protocol === WIKI_GIT_PROTOCOL || input.protocol === ARTIFACT_STREAM_PROTOCOL) return false;
    if (!input.presentedGrant) return false;
    if (!deviceConnectionGrantAllowsProtocol(input.presentedGrant, input.protocol)) return false;

    const direction = input.direction ?? 'inbound';
    return verifyDeviceConnectionGrant({
      grant: input.presentedGrant,
      verificationPublicKeyMultibase: this.options.grantVerificationPublicKeyMultibase,
      subjectPeerId: direction === 'outbound' ? this.options.localPeerId : input.remotePeerId,
      allowedPeerId: direction === 'outbound' ? input.remotePeerId : this.options.localPeerId,
      now: this.options.now?.(),
    });
  }
}
