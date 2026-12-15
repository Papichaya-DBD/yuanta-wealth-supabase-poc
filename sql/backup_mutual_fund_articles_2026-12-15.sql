-- Backup of public.mutual_fund_articles before the 2026-12-15 change (yearly rows
-- skipped). Restore with this file if anything downstream breaks.
-- Before: 223 rows in mutual_fund_articles (md5 04f34635f72f0f5fc9fa331e0942556f),
--         11 rows in mutual_fund_latest_article (md5 c7d925ea72733d008a0670159875df88).
CREATE OR REPLACE VIEW public.mutual_fund_articles WITH (security_invoker = true) AS
 WITH buy_lists AS (
         SELECT 'weekly'::text AS report_type,
            weekly_buy_list.week_slug,
            weekly_buy_list.week_start_date,
            weekly_buy_list.week_end_date,
            weekly_buy_list.main_title,
            weekly_buy_list.page_subtitle,
            ARRAY['Global Fixed Income'::text, 'Global Equity'::text, COALESCE(NULLIF(weekly_buy_list.sat_1_sub, ''::text), weekly_buy_list.sat_1_name), COALESCE(NULLIF(weekly_buy_list.sat_2_sub, ''::text), weekly_buy_list.sat_2_name), COALESCE(NULLIF(weekly_buy_list.sat_3_sub, ''::text), weekly_buy_list.sat_3_name), COALESCE(NULLIF(weekly_buy_list.sat_4_sub, ''::text), weekly_buy_list.sat_4_name), COALESCE(NULLIF(weekly_buy_list.sat_5_sub, ''::text), weekly_buy_list.sat_5_name), COALESCE(NULLIF(weekly_buy_list.sat_6_sub, ''::text), weekly_buy_list.sat_6_name), COALESCE(NULLIF(weekly_buy_list.sat_7_sub, ''::text), weekly_buy_list.sat_7_name), COALESCE(NULLIF(weekly_buy_list.sat_8_sub, ''::text), weekly_buy_list.sat_8_name)] AS asset_names,
            ARRAY[weekly_buy_list.gfi_funds, weekly_buy_list.geq_funds, weekly_buy_list.sat_1_funds, weekly_buy_list.sat_2_funds, weekly_buy_list.sat_3_funds, weekly_buy_list.sat_4_funds, weekly_buy_list.sat_5_funds, weekly_buy_list.sat_6_funds, weekly_buy_list.sat_7_funds, weekly_buy_list.sat_8_funds] AS fund_cols
           FROM weekly_buy_list
        UNION ALL
         SELECT 'monthly'::text AS text,
            monthly_buy_list.week_slug,
            monthly_buy_list.week_start_date,
            monthly_buy_list.week_end_date,
            monthly_buy_list.main_title,
            monthly_buy_list.page_subtitle,
            ARRAY['Global Fixed Income'::text, 'Global Equity'::text, COALESCE(NULLIF(monthly_buy_list.sat_1_sub, ''::text), monthly_buy_list.sat_1_name), COALESCE(NULLIF(monthly_buy_list.sat_2_sub, ''::text), monthly_buy_list.sat_2_name), COALESCE(NULLIF(monthly_buy_list.sat_3_sub, ''::text), monthly_buy_list.sat_3_name), COALESCE(NULLIF(monthly_buy_list.sat_4_sub, ''::text), monthly_buy_list.sat_4_name), COALESCE(NULLIF(monthly_buy_list.sat_5_sub, ''::text), monthly_buy_list.sat_5_name), COALESCE(NULLIF(monthly_buy_list.sat_6_sub, ''::text), monthly_buy_list.sat_6_name), COALESCE(NULLIF(monthly_buy_list.sat_7_sub, ''::text), monthly_buy_list.sat_7_name), COALESCE(NULLIF(monthly_buy_list.sat_8_sub, ''::text), monthly_buy_list.sat_8_name)] AS "array",
            ARRAY[monthly_buy_list.gfi_funds, monthly_buy_list.geq_funds, monthly_buy_list.sat_1_funds, monthly_buy_list.sat_2_funds, monthly_buy_list.sat_3_funds, monthly_buy_list.sat_4_funds, monthly_buy_list.sat_5_funds, monthly_buy_list.sat_6_funds, monthly_buy_list.sat_7_funds, monthly_buy_list.sat_8_funds] AS "array"
           FROM monthly_buy_list
        ), pdfs AS (
         SELECT 'weekly'::text AS report_type,
            weekly_pdf.week_slug,
            weekly_pdf.pdf_url ->> 'url'::text AS pdf_url
           FROM weekly_pdf
        UNION ALL
         SELECT 'monthly'::text AS text,
            monthly_pdf.week_slug,
            monthly_pdf.pdf_url ->> 'url'::text
           FROM monthly_pdf
        ), picks AS (
         SELECT b.report_type,
            b.week_slug,
            b.week_start_date,
            b.week_end_date,
            b.main_title,
            b.page_subtitle,
            t.asset_name,
            upper(TRIM(BOTH FROM split_part(item.item, ':'::text, 1))) AS fund_code
           FROM buy_lists b
             CROSS JOIN LATERAL UNNEST(b.asset_names, b.fund_cols) t(asset_name, col)
             CROSS JOIN LATERAL regexp_split_to_table(t.col, '\s*,\s*'::text) item(item)
          WHERE item.item <> ''::text
        ), grouped AS (
         SELECT picks.fund_code,
            picks.report_type,
            picks.week_slug,
            picks.week_start_date,
            picks.week_end_date,
            picks.main_title,
            picks.page_subtitle,
            string_agg(DISTINCT picks.asset_name, ', '::text) AS asset_name
           FROM picks
          GROUP BY picks.fund_code, picks.report_type, picks.week_slug, picks.week_start_date, picks.week_end_date, picks.main_title, picks.page_subtitle
        )
 SELECT g.fund_code,
    d.fund_name,
    g.asset_name,
    g.report_type,
    g.week_slug::date AS article_date,
    g.week_start_date,
    g.week_end_date,
    g.main_title,
    g.page_subtitle,
    p.pdf_url,
    d.ai_summary,
    d.content
   FROM grouped g
     JOIN fund_detail d ON upper(TRIM(BOTH FROM d.ticker)) = g.fund_code AND d.fund_type = 'mf'::text
     LEFT JOIN pdfs p ON p.report_type = g.report_type AND p.week_slug = g.week_slug;
