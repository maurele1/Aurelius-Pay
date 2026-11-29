import { Passkey } from 'react-native-passkey';
import {
  type AuthenticationJSON,
  type CreationOptionsJSON,
  PasskeyCancelled,
  type PasskeyProvider,
  type RegistrationJSON,
  type RequestOptionsJSON,
} from './passkey';

/**
 * The phone's platform passkey. Works only in a development or store build (not Expo Go), once
 * our domain publishes apple-app-site-association and assetlinks.json for the app.
 */
export class NativePasskey implements PasskeyProvider {
  readonly simulated = false;

  async create(options: CreationOptionsJSON): Promise<RegistrationJSON> {
    try {
      return (await Passkey.create(options as never)) as unknown as RegistrationJSON;
    } catch {
      throw new PasskeyCancelled();
    }
  }

  async get(options: RequestOptionsJSON): Promise<AuthenticationJSON> {
    try {
      return (await Passkey.get(options as never)) as unknown as AuthenticationJSON;
    } catch {
      throw new PasskeyCancelled();
    }
  }
}
