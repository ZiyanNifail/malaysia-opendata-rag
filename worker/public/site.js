// What DataMY shows under a source title. `read_to` is the newest period in the rows that were read.
export const details = (source) => [
  source.agency,
  source.frequency && `${source.frequency} data`,
  source.read_to && `read up to ${source.read_to}`,
  source.old_copy && "older copy",
];
