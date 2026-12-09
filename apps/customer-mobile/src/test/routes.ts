import AccountScreen from '../../app/account/index';
import BusinessLink from '../../app/account/business-link';
import ChangePin from '../../app/account/change-pin';
import CloseAccount from '../../app/account/close';
import MyData from '../../app/account/my-data';
import Devices from '../../app/account/devices';
import LimitsScreen from '../../app/account/limits';
import Card from '../../app/card/index';
import CardReceive from '../../app/card/receive';
import ComingSoon from '../../app/coming-soon';
import RequestScreen from '../../app/requests/[id]';
import Requests from '../../app/requests/index';
import NewRequest from '../../app/requests/new';
import NearbySession from '../../app/nearby/[id]';
import Nearby from '../../app/nearby/index';
import NearbyRadio from '../../app/nearby/radio';
import NearbyScan from '../../app/nearby/scan';
import Deposit from '../../app/deposit';
import Diaspora from '../../app/diaspora/index';
import ReceivedReceipt from '../../app/diaspora/received/[id]';
import Received from '../../app/diaspora/received/index';
import TopupStatus from '../../app/topup/[id]';
import Topup from '../../app/topup/index';
import GroupScreen from '../../app/groups/[id]/index';
import Invite from '../../app/groups/[id]/invite';
import Proposals from '../../app/groups/[id]/proposals';
import ProposeRules from '../../app/groups/[id]/rules';
import Schedule from '../../app/groups/[id]/schedule';
import Groups from '../../app/groups/index';
import NewGroup from '../../app/groups/new';
import History from '../../app/history/index';
import Home from '../../app/home';
import Start from '../../app/index';
import Login from '../../app/login';
import PayBills from '../../app/pay/bills';
import Pay from '../../app/pay/index';
import PayInvoice from '../../app/pay/invoice';
import PayScan from '../../app/pay/scan';
import Receive from '../../app/receive';
import ReceiptScreen from '../../app/receipt/[orderId]';
import ProblemScreen from '../../app/problem/[orderId]';
import Compromised from '../../app/account/compromised';
import SupportCases from '../../app/support/index';
import NewSupportCase from '../../app/support/new';
import SupportCaseScreen from '../../app/support/[id]';
import Recovery from '../../app/recovery';
import Amount from '../../app/send/amount';
import Recipient from '../../app/send/index';
import PaymentPin from '../../app/send/pin';
import Review from '../../app/send/review';
import Scan from '../../app/send/scan';
import Status from '../../app/send/status';
import BackupCodes from '../../app/signup/backup-codes';
import Done from '../../app/signup/done';
import Identity from '../../app/signup/identity';
import CreatePin from '../../app/signup/pin';
import Welcome from '../../app/welcome';
import WithdrawalScreen from '../../app/withdraw/[id]';
import WithdrawAmount from '../../app/withdraw/amount';
import WithdrawPoint from '../../app/withdraw/index';
import WithdrawPin from '../../app/withdraw/pin';
import WithdrawReview from '../../app/withdraw/review';

/** Every screen of app/, for tests that walk through several of them. */
export const allRoutes = {
  index: Start,
  welcome: Welcome,
  login: Login,
  recovery: Recovery,
  home: Home,
  receive: Receive,
  'card/index': Card,
  'card/receive': CardReceive,
  'requests/index': Requests,
  'nearby/index': Nearby,
  'nearby/scan': NearbyScan,
  'nearby/radio': NearbyRadio,
  'nearby/[id]': NearbySession,
  'requests/new': NewRequest,
  'requests/[id]': RequestScreen,
  'coming-soon': ComingSoon,
  deposit: Deposit,
  'diaspora/index': Diaspora,
  'diaspora/received/index': Received,
  'diaspora/received/[id]': ReceivedReceipt,
  'topup/index': Topup,
  'topup/[id]': TopupStatus,
  'withdraw/index': WithdrawPoint,
  'withdraw/amount': WithdrawAmount,
  'withdraw/review': WithdrawReview,
  'withdraw/pin': WithdrawPin,
  'withdraw/[id]': WithdrawalScreen,
  'signup/identity': Identity,
  'signup/pin': CreatePin,
  'signup/backup-codes': BackupCodes,
  'signup/done': Done,
  'send/index': Recipient,
  'send/scan': Scan,
  'send/amount': Amount,
  'send/review': Review,
  'send/pin': PaymentPin,
  'send/status': Status,
  'pay/index': Pay,
  'pay/scan': PayScan,
  'pay/bills': PayBills,
  'pay/invoice': PayInvoice,
  'history/index': History,
  'receipt/[orderId]': ReceiptScreen,
  'problem/[orderId]': ProblemScreen,
  'account/compromised': Compromised,
  'support/index': SupportCases,
  'support/new': NewSupportCase,
  'support/[id]': SupportCaseScreen,
  'account/index': AccountScreen,
  'account/devices': Devices,
  'account/limits': LimitsScreen,
  'account/business-link': BusinessLink,
  'account/change-pin': ChangePin,
  'account/close': CloseAccount,
  'account/my-data': MyData,
  'groups/index': Groups,
  'groups/new': NewGroup,
  'groups/[id]/index': GroupScreen,
  'groups/[id]/invite': Invite,
  'groups/[id]/rules': ProposeRules,
  'groups/[id]/schedule': Schedule,
  'groups/[id]/proposals': Proposals,
};
