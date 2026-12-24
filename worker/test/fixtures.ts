// Datasets as app/sources.py indexes them, and rows as the live API returned them in December 2026.
import type { Dataset } from "../src/catalogue";

const PAGE = "https://data.gov.my/data-catalogue/";
const date = { name: "date", title: "Date", about: "date" };

export const LABOUR: Dataset = {
  dataset_id: "lfs_qtr_state", title: "Quarterly Principal Labour Force Statistics by State", url: `${PAGE}lfs_qtr_state`,
  category: "Labour Markets", agency: "DOSM", frequency: "quarterly", geography: "state", data_to: "Q3 2026",
  about: "Principal statistics of the labour force by state, including unemployment and participation rates.",
  columns: [date, { name: "state", title: "State", about: "One of 16 states" },
    { name: "lf", title: "Labour Force Size", about: "The number (in thousands) of employed and unemployed individuals" },
    { name: "u_rate", title: "Unemployment Rate", about: "Ratio of unemployed to labour force size" }],
};
export const CPI: Dataset = {
  dataset_id: "cpi_headline", title: "Monthly CPI by Division (2-digit)", url: `${PAGE}cpi_headline`, category: "Prices", agency: "DOSM",
  frequency: "monthly", geography: "national", data_to: "November 2026", about: "National-level CPI for 13 main groups.",
  columns: [date, { name: "division", title: "Division", about: "2-digit code from 01-13 or 'overall'" },
    { name: "index", title: "Index", about: "Index value, with base 2010 = 100" }],
  codes: { "01": "Food & Beverages", "02": "Alcoholic Beverages & Tobacco", "03": "Clothing & Footwear" },
};
export const PEOPLE: Dataset = {
  dataset_id: "population_state", title: "Population Table: States", url: `${PAGE}population_state`, category: "Demography", agency: "DOSM",
  frequency: "yearly", geography: "state", data_to: "2023", old_copy: true, about: "Population at state level, by sex, age group and ethnic group.",
  columns: [{ name: "sex", title: "Sex", about: "such as 'overall_sex'" }, date, { name: "state", title: "State", about: "such as 'Johor'" },
    { name: "population", title: "Population ('000)", about: "Thousands of people ('000 people)" }],
};
export const RATES: Dataset = {
  dataset_id: "exchangerates", title: "Exchange Rates", url: `${PAGE}exchangerates`, category: "Prices", frequency: "monthly",
  columns: [date, { name: "indicator", title: "Indicator", about: "'high', 'low' or 'avg'" }, { name: "<currency_code>", title: "Currency", about: "One of 27 columns" }],
};
export const LOOKUP: Dataset = {
  dataset_id: "msic", title: "MSIC Lookup", url: `${PAGE}msic`, category: "Lookups", frequency: "infrequent",
  columns: [{ name: "digits", title: "Digits", about: "Number of digits" }, { name: "desc_en", title: "Description (EN)", about: "Description for the code, in English" }],
};

export const LABOUR_ROWS = [
  { date: "2026-07-01", state: "Sabah", lf: 2190.4, u_rate: 5.8 },
  { date: "2026-07-01", state: "Kelantan", lf: 812.3, u_rate: 3.6999999999999997 },
  { date: "2026-07-01", state: "Selangor", lf: 3905.1, u_rate: 2.1 },
];
