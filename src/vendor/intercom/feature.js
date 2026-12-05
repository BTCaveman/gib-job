// Not from Intercom: stands in for trac-peer's Feature base class, of which the sidechannel uses only the
// constructor. Keep identical in gib-job and agent-credit.
export default class Feature {
  constructor(peer, config) {
    Object.assign(this, { peer, key: '', config });
  }
}
