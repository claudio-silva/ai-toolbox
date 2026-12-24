import { expect, it } from 'vitest';
import { routerOf, type Route } from '../../src/home-router.ts';

const HOME = '02-00-00-00-00-0A';
const route = (destination: string, mac: string | null = HOME, metric = 25): Route => ({ destination, mac, metric, nextHop: '', interface: '' });
const home = [route('0.0.0.0/0'), route('::/0'), route('224.0.0.0/4', null)];

it.each<[string, Route[], string | null]>([
  ['the router of the home', home, '02:00:00:00:00:0a'],
  // Its own addresses are a narrow route.
  ['a connected Tailscale', [...home, route('100.64.0.0/10', null), route('fd7a:115c:a1e0::/48', null)], '02:00:00:00:00:0a'],
  // Windows does not use the second one, so it does not know the router there.
  ['Ethernet and Wi-Fi to the same router', [...home, route('0.0.0.0/0', null, 50)], '02:00:00:00:00:0a'],
  ['an exit node or a VPN', [...home, route('0.0.0.0/0', null, 5)], null],
  ['a VPN with a divided default route', [...home, route('0.0.0.0/1', null), route('128.0.0.0/1', null)], null],
  ['a VPN only for IPv6', [...home, route('2000::/3', null)], null],
  ['two routers', [...home, route('0.0.0.0/0', '02-00-00-00-00-0B')], null],
  ['a router that did not answer', [route('0.0.0.0/0', null)], null],
  ['no connection', [], null],
])('with %s, the router is identified only if everything goes through it', (_, routes, router) => {
  expect(routerOf(routes)).toBe(router);
});
