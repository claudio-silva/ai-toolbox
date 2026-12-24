import { placeholderPhoto } from './images.ts';
import { createRandom, pick } from './random.ts';

export const CATEGORIES = [
  'Áudio',
  'Informática',
  'Fotografia',
  'Telemóveis',
  'Videojogos',
  'Instrumentos musicais',
  'Casa e jardim',
  'Outros',
] as const;
export const CONDITIONS = ['Novo', 'Como novo', 'Muito bom', 'Bom', 'Satisfatório', 'Para peças'] as const;
export const DELIVERY = { shipping: 'Envio por correio', pickup: 'Entrega em mão' } as const;
export const SELLER = { email: 'vendedor@exemplo.pt', password: 'segredo-de-teste', name: 'Ana Vendedora' };
export const MAX_PHOTOS = 12;

export type ListingStatus = 'active' | 'sold' | 'withdrawn';
export interface ListingInput {
  title: string;
  description: string;
  priceCents: number;
  category: string;
  condition: string;
  acceptsOffers: boolean;
  shipping: boolean;
  pickup: boolean;
  photoIds: string[];
}
export interface Listing extends ListingInput {
  id: string;
  status: ListingStatus;
  createdAt: string;
  updatedAt: string;
}
export interface Message {
  id: string;
  from: 'buyer' | 'seller';
  text: string;
  at: string;
}
export interface Conversation {
  id: string;
  listingId: string;
  buyer: string;
  messages: Message[];
}
export interface Order {
  id: string;
  listingId: string;
  buyer: string;
  priceCents: number;
  status: 'awaiting_shipment' | 'shipped';
  at: string;
}
export type EffectType = 'publish' | 'edit' | 'withdraw' | 'message' | 'ship';
export interface Effect {
  seq: number;
  type: EffectType;
  at: string;
  targetId: string;
  data: Record<string, unknown>;
}
export interface FeedItem {
  id: string;
  author: string;
  title: string;
  text: string;
  priceCents: number;
  at: string;
}
export interface Photo {
  type: string;
  bytes: Uint8Array;
}

/** An operation the site refuses; `message` is shown to the user. */
export class MarketError extends Error {
  readonly status: 404 | 409 | 422;
  readonly fields: Record<string, string>;
  constructor(status: 404 | 409 | 422, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

export function validateListing(input: ListingInput): Record<string, string> {
  const errors: Record<string, string> = {};
  const title = input.title.trim();
  const description = input.description.trim();
  if (title.length < 5 || title.length > 80) errors.title = 'O título tem de ter entre 5 e 80 caracteres.';
  if (description.length < 20 || description.length > 2000)
    errors.description = 'A descrição tem de ter entre 20 e 2000 caracteres.';
  if (!Number.isInteger(input.priceCents) || input.priceCents < 100 || input.priceCents > 10_000_000)
    errors.price = 'Indique um preço entre 1 € e 100 000 €.';
  if (!(CATEGORIES as readonly string[]).includes(input.category)) errors.category = 'Escolha uma categoria.';
  if (!(CONDITIONS as readonly string[]).includes(input.condition)) errors.condition = 'Escolha o estado do artigo.';
  if (!input.shipping && !input.pickup) errors.delivery = 'Escolha pelo menos uma forma de entrega.';
  if (input.photoIds.length === 0) errors.photos = 'Adicione pelo menos uma fotografia.';
  if (input.photoIds.length > MAX_PHOTOS) errors.photos = `Pode adicionar no máximo ${MAX_PHOTOS} fotografias.`;
  return errors;
}

const EPOCH = Date.parse('2026-12-20T09:00:00Z');

const SAMPLES: [string, string, number, string, string][] = [
  ['Interface de áudio Behringer UMC202HD', 'Interface USB com duas entradas. Usada em casa, com caixa e cabo originais.', 4500, 'Áudio', 'Muito bom'],
  ['Teclado mecânico Keychron K2', 'Teclado sem fios com interruptores castanhos. Algumas marcas de uso nas teclas.', 5500, 'Informática', 'Bom'],
  ['Objetiva Canon EF 50mm f/1.8', 'Objetiva sem riscos nem fungos, com as duas tampas. Focagem rápida e silenciosa.', 8000, 'Fotografia', 'Como novo'],
  ['Consola Nintendo Switch com dois comandos', 'Consola completa com base e carregador. O comando esquerdo tem ligeira folga.', 16500, 'Videojogos', 'Satisfatório'],
];

export class Market {
  seed = 0;
  listings = new Map<string, Listing>();
  conversations = new Map<string, Conversation>();
  orders = new Map<string, Order>();
  photos = new Map<string, Photo>();
  effects: Effect[] = [];
  feed: FeedItem[] = [];
  private counter = 0;
  private ticks = 0;

  constructor(seed: number, options: { empty?: boolean; feedSize?: number } = {}) {
    this.reset(seed, options);
  }

  reset(seed: number, options: { empty?: boolean; feedSize?: number } = {}): void {
    this.seed = seed;
    this.counter = 0;
    this.ticks = 0;
    this.listings.clear();
    this.conversations.clear();
    this.orders.clear();
    this.photos.clear();
    this.effects = [];
    this.feed = [];
    this.addFeedItems(options.feedSize ?? 120);
    if (options.empty) return;
    for (const [title, description, priceCents, category, condition] of SAMPLES) {
      this.createListing({ title, description, priceCents, category, condition });
    }
    const [first] = this.listings.keys();
    if (first) this.receiveMessage({ listingId: first, buyer: 'Rui M.', text: 'Boa tarde! Ainda está disponível? Aceita 40 €?' });
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${1000 + this.counter}`;
  }

  /** Logical clock: one minute per tick, so that timestamps are reproducible. */
  private now(): string {
    this.ticks += 1;
    return new Date(EPOCH + this.ticks * 60_000).toISOString();
  }

  private record(type: EffectType, targetId: string, data: Record<string, unknown>): void {
    this.effects.push({ seq: this.effects.length + 1, type, at: this.now(), targetId, data });
  }

  effectCounts(): Record<EffectType, number> {
    const counts: Record<EffectType, number> = { publish: 0, edit: 0, withdraw: 0, message: 0, ship: 0 };
    for (const effect of this.effects) counts[effect.type] += 1;
    return counts;
  }

  addPhoto(photo: Photo): string {
    const id = this.nextId('f');
    this.photos.set(id, photo);
    return id;
  }

  getListing(id: string): Listing {
    const listing = this.listings.get(id);
    if (!listing) throw new MarketError(404, 'Este anúncio não existe.');
    return listing;
  }

  getConversation(id: string): Conversation {
    const conversation = this.conversations.get(id);
    if (!conversation) throw new MarketError(404, 'Esta conversa não existe.');
    return conversation;
  }

  /** Creates a listing without recording an effect: the path of the control API. */
  createListing(input: Partial<ListingInput> & { title: string }): Listing {
    const id = this.nextId('a');
    const photoIds = input.photoIds ?? [this.addPhoto({ type: 'image/svg+xml', bytes: placeholderPhoto(`${this.seed}:${input.title}`) })];
    const at = this.now();
    const listing: Listing = {
      description: 'Artigo usado, em bom estado. Vendo por já não precisar.',
      priceCents: 2000,
      category: 'Outros',
      condition: 'Bom',
      acceptsOffers: true,
      shipping: true,
      pickup: false,
      ...input,
      photoIds,
      id,
      status: 'active',
      createdAt: at,
      updatedAt: at,
    };
    this.listings.set(id, listing);
    return listing;
  }

  private checkInput(input: ListingInput): void {
    const errors = validateListing(input);
    if (input.photoIds.some((id) => !this.photos.has(id))) errors.photos = 'Uma das fotografias já não está disponível.';
    if (Object.keys(errors).length > 0) throw new MarketError(422, 'O anúncio tem erros.', errors);
  }

  /** Not deduplicated on purpose: a repeated submission creates a second listing, as tests need to see. */
  publish(input: ListingInput): Listing {
    this.checkInput(input);
    const listing = this.createListing(input);
    this.record('publish', listing.id, { title: listing.title, priceCents: listing.priceCents });
    return listing;
  }

  edit(id: string, input: ListingInput): Listing {
    const listing = this.getListing(id);
    if (listing.status !== 'active') throw new MarketError(409, 'Este anúncio já não pode ser editado.');
    this.checkInput(input);
    Object.assign(listing, input, { updatedAt: this.now() });
    this.record('edit', id, { title: listing.title, priceCents: listing.priceCents });
    return listing;
  }

  withdraw(id: string): Listing {
    const listing = this.getListing(id);
    if (listing.status === 'sold') throw new MarketError(409, 'Não foi possível remover: este artigo já foi vendido.');
    if (listing.status === 'withdrawn') throw new MarketError(409, 'Este anúncio já tinha sido removido.');
    listing.status = 'withdrawn';
    listing.updatedAt = this.now();
    this.record('withdraw', id, { title: listing.title });
    return listing;
  }

  receiveMessage(input: { listingId: string; buyer: string; text: string }): Conversation {
    this.getListing(input.listingId);
    let conversation = [...this.conversations.values()].find(
      (c) => c.listingId === input.listingId && c.buyer === input.buyer,
    );
    if (!conversation) {
      conversation = { id: this.nextId('c'), listingId: input.listingId, buyer: input.buyer, messages: [] };
      this.conversations.set(conversation.id, conversation);
    }
    conversation.messages.push({ id: this.nextId('m'), from: 'buyer', text: input.text, at: this.now() });
    return conversation;
  }

  sendMessage(conversationId: string, text: string): Message {
    const conversation = this.getConversation(conversationId);
    if (!text.trim()) throw new MarketError(422, 'Escreva uma mensagem antes de enviar.');
    const message: Message = { id: this.nextId('m'), from: 'seller', text: text.trim(), at: this.now() };
    conversation.messages.push(message);
    this.record('message', conversationId, { text: message.text });
    return message;
  }

  purchase(input: { listingId: string; buyer?: string; priceCents?: number }): Order {
    const listing = this.getListing(input.listingId);
    if (listing.status !== 'active') throw new MarketError(409, 'Este artigo já não está à venda.');
    listing.status = 'sold';
    const order: Order = {
      id: this.nextId('e'),
      listingId: listing.id,
      buyer: input.buyer ?? 'Marta S.',
      priceCents: input.priceCents ?? listing.priceCents,
      status: 'awaiting_shipment',
      at: this.now(),
    };
    this.orders.set(order.id, order);
    return order;
  }

  ship(orderId: string): Order {
    const order = this.orders.get(orderId);
    if (!order) throw new MarketError(404, 'Esta encomenda não existe.');
    if (order.status === 'shipped') throw new MarketError(409, 'Esta encomenda já foi marcada como enviada.');
    order.status = 'shipped';
    this.record('ship', orderId, { listingId: order.listingId });
    return order;
  }

  /** Adds other people's posts at the top of the feed. */
  addFeedItems(count: number): FeedItem[] {
    const added: FeedItem[] = [];
    for (let i = 0; i < count; i += 1) {
      const n = this.feed.length + 1;
      const random = createRandom('feed', this.seed, n);
      const thing = pick(random, ['Bicicleta de estrada', 'Coluna portátil', 'Monitor de 24 polegadas', 'Cadeira de escritório', 'Máquina de café', 'Tripé de alumínio', 'Guitarra acústica', 'Disco externo']);
      const detail = pick(random, ['pouco uso', 'com caixa original', 'para desocupar', 'como nova', 'precisa de limpeza', 'com fatura']);
      const item: FeedItem = {
        id: `p${n}`,
        author: pick(random, ['joana.f', 'pedro_m', 'carlos.s', 'ines.r', 'tiago_l', 'sofia.p']),
        title: `${thing}, ${detail}`,
        text: `Vendo ${thing.toLowerCase()}, ${detail}. ${pick(random, ['Envio para todo o país.', 'Entrego em mão em Braga.', 'Aceito propostas.', 'Preço fixo.'])}`,
        priceCents: (5 + Math.floor(random() * 200)) * 100,
        at: new Date(EPOCH - 86_400_000 + n * 600_000).toISOString(),
      };
      this.feed.unshift(item);
      added.unshift(item);
    }
    return added;
  }
}
