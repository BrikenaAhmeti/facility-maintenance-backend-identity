function normalizeAddressPart(value: string) {
  return value.trim().replace(/\s+/g, ' ').normalize().toLowerCase();
}

export function siteAddressKey({ city, address }: { city: string; address: string }) {
  return JSON.stringify([normalizeAddressPart(city), normalizeAddressPart(address)]);
}
