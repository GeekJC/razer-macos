import { Feature } from './feature';
import { FeatureIdentifier } from './featureidentifier';

export class FeatureLayered extends Feature {
  constructor(config) {
    super(FeatureIdentifier.LAYERED, config);
  }

  getDefaultConfiguration() {
    return {
      rows: -1,
      cols: -1,
    };
  }
}
