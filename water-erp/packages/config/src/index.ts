export { PORTS } from './ports';
export type { AppName } from './ports';
export { PORTAL_DOMAINS, inDomainFamily, portalFromHostname, portalOriginForHost, apiLoopbackOrigin } from './domains';
export { portalURL, landingURL, ROLE_PORTAL, ROLE_LANDING, apiOrigin, portalOrigin, gatewayWsUrl, bidWsUrl, notificationWsUrl } from './urls';
export { wantsHtmlPage, renderErrorPage } from './error-page';
export type { ErrorPageInput } from './error-page';
