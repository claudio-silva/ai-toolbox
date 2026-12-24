import { describe, expect, it } from 'vitest';
import { signAuthorization, verifyAuthorization, type Authorization } from '../../src/authorization.ts';
import { objectIn, pathMatches, urlMatches } from '../../src/page/pattern.ts';
import { parseSelector } from '../../src/page/target.ts';
import { sameText } from '../../src/page/text.ts';
import { parseSteps } from '../../src/steps.ts';

describe('steps', () => {
  it.each([
    ['nothing', []],
    ['an unknown verb', [{ evaluate: 'document.title' }]],
    ['two verbs', [{ open: 'home', look: true }]],
    ['an unknown field', [{ click: 'button:A', force: true }]],
    ['an effect', [{ click: 'button:Publicar', effect: 'publish', expect: { visible: 'heading:Feito' } }]],
    ['a drag to a point outside the page', [{ drag: { from: 'a', to: { x: 1.5, y: 0.5 } } }]],
    ['a point outside the page', [{ move: { x: 1.2, y: 0 } }]],
    ['an unknown role', [{ click: { role: 'knob', name: 'A' } }]],
    ['too many steps', Array.from({ length: 101 }, () => ({ look: true }))],
    ['something of the second iteration', [{ look: { diff: true } }]],
  ])('refuses %s', (_, steps) => {
    expect(() => parseSteps(steps)).toThrow();
  });
});

describe('targets', () => {
  it.each([
    ['button:Publicar', { role: 'button', name: 'Publicar' }],
    ['Preço (€)', { name: 'Preço (€)' }],
    ['Nota: importante', { name: 'Nota: importante' }],
    ['alert', { role: 'alert' }],
    ['text:Vendido', { text: 'Vendido' }],
    ['css:.a:hover', { css: '.a:hover' }],
    ['@e12', { ref: '@e12' }],
  ])('%s', (input, selector) => {
    expect(parseSelector(input)).toEqual(selector);
  });

  it('labels are compared without case, accents or spacing, and nothing else', () => {
    expect(sameText('  DESCRIÇÃO\n do artigo', 'descricao do artigo')).toBe(true);
    expect(sameText('Publicar', 'Publicar e destacar')).toBe(false);
    expect(sameText('Preço (€)', 'Preço')).toBe(false);
  });
});

describe('addresses', () => {
  it('an encoded address does not escape a rule', () => {
    expect(pathMatches('/__control*', 'http://x/%5F%5Fcontrol/reset')).toBe(true);
    expect(pathMatches('/anuncios/*', 'http://x/anunciosx')).toBe(false);
    expect(pathMatches('/a.b', 'http://x/aXb')).toBe(false);
  });

  it('the object is one segment of the path', () => {
    expect(objectIn('/anuncios/{object}/editar', 'http://x/anuncios/a1/editar?y=1')).toBe('a1');
    expect(objectIn('/anuncios/{object}', 'http://x/anuncios/a1/editar')).toBeNull();
    expect(urlMatches('/anuncios?q=*', 'http://x/anuncios?q=abc')).toBe(true);
  });
});

describe('authorizations', () => {
  const secret = 's'.repeat(40);
  const authorization: Authorization = { id: 'a1', client: 'c', site: 's', account: 'a', operation: 'publish', declaration: 'd', object: 'o', values: { price: '45' }, version: 'v', expiresAt: '2026-12-23T12:00:00Z' };

  it('are read back only with the same secret', () => {
    const token = signAuthorization(authorization, secret);
    expect(verifyAuthorization(token, secret)).toEqual(authorization);
    expect(verifyAuthorization(token, 'x'.repeat(40))).toBeNull();
  });

  it('cannot be changed', () => {
    const [payload, signature] = signAuthorization(authorization, secret).split('.') as [string, string];
    const cheaper = Buffer.from(JSON.stringify({ ...authorization, values: { price: '1' } })).toString('base64url');
    for (const token of [`${cheaper}.${signature}`, `${payload}.`, payload, '', `${payload}.${signature}.x`, `.${signature}`]) expect(verifyAuthorization(token, secret)).toBeNull();
  });
});
