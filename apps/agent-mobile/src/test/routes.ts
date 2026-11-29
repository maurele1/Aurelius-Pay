import Count from '../../app/count';
import DepositStart from '../../app/deposit/index';
import DepositPin from '../../app/deposit/pin';
import DepositReview from '../../app/deposit/review';
import Start from '../../app/index';
import Link from '../../app/link';
import Login from '../../app/login';
import OpenTill from '../../app/open-till';
import Operation from '../../app/operation/[id]';
import Points from '../../app/points';
import TillScreen from '../../app/till';
import Welcome from '../../app/welcome';
import WithdrawalCode from '../../app/withdrawal/code';
import Withdrawals from '../../app/withdrawal/index';
import WithdrawalScan from '../../app/withdrawal/scan';

/** Every screen of app/, for tests that walk through several of them. */
export const allRoutes = {
  index: Start,
  welcome: Welcome,
  link: Link,
  login: Login,
  points: Points,
  'open-till': OpenTill,
  till: TillScreen,
  count: Count,
  'deposit/index': DepositStart,
  'deposit/review': DepositReview,
  'deposit/pin': DepositPin,
  'withdrawal/index': Withdrawals,
  'withdrawal/code': WithdrawalCode,
  'withdrawal/scan': WithdrawalScan,
  'operation/[id]': Operation,
};
