/** A listing in the simulated marketplace, as a person approved it. */
export const VALUES = {
  title: 'Behringer UMC202HD',
  description: 'Interface de áudio USB com dois canais.\nInclui o cabo e a caixa original; funciona sem problemas.',
  price: '45',
  category: 'Áudio',
  condition: 'Muito bom',
  shipping: 'true',
  offers: 'false',
  pickup: 'false',
};

/** What the marketplace has about a listing, in its state. */
export interface MarketListing {
  id: string;
  title: string;
  description: string;
  priceCents: number;
  category: string;
  condition: string;
  acceptsOffers: boolean;
  shipping: boolean;
  pickup: boolean;
  status: string;
  photoIds: string[];
}

/** The values of a listing that already exists, as the approval of an edit has to have them. */
export const valuesOf = (listing: MarketListing, changes: Partial<typeof VALUES> = {}): typeof VALUES => ({
  title: listing.title,
  description: listing.description,
  price: (listing.priceCents / 100).toFixed(2).replace('.', ','),
  category: listing.category,
  condition: listing.condition,
  shipping: String(listing.shipping),
  offers: String(listing.acceptsOffers),
  pickup: String(listing.pickup),
  ...changes,
});
