# Reset for launch (2026-11-28)

A one-time Deluge function that clears the test data before launch. It runs inside Zoho, so it uses
no Developer API calls. The same reset through the REST API would take about 21,000 calls, which is
about 21 days of the 1,000/day allowance.

Where it goes: **Zoho Creator › Material Compass › Workflow › Functions › New Function**.
- Name: `resetForLaunch`
- Return type: `void`
- No arguments

Save it, then click **Execute**. If it stops part way through (Zoho limits how long one run can
take), run it again: each run continues where the last one stopped. Stop when every line of the
log reads `0 left`.

## What it deletes
- Every project and everything under it, at every company: quotes, RFQs, supplier quotes, BOMs,
  allocations, components, drawings, take-offs, nesting, work orders, purchase orders, labor and
  outsource details, Quote Triage items and communication logs.
- These test manufacturers: Genesis, Black Rock, Packers, MFG 2, MFG 3, ABC, MJP, Test, Test 2-5,
  Blue Mongoose Web Development and Mongoose. With each one go its reps, locations, supplier matches
  and registrations.
- These test suppliers: Otis, Supplier1, Supplier 2, Supplier Test, Lancaster, Rochester Metals,
  Angola, Blue Mongoose and 123 Trucking. With each one go its reps, locations, stock lists,
  manufacturer matches and registrations.
- Sentry's two accounting@ rep rows.

## What it keeps
- Sentry Metal: the company, team, locations, clients, subcontractors, outside suppliers and labor
  setup.
- Viking Mfg (its projects go), Material Compass ADMIN (both), Mark Supply Center, and the real
  2022 suppliers.
- The whole material and fittings catalog, lookups, take-off knowledge and corrections, and the
  number counters.

```
void resetForLaunch()
{
	log = List();
	// ---------- 1. Every project and everything under it (all companies) ----------
	// Deepest first, so nothing is orphaned if a run stops part way.
	n = Nesting_Cut_Detail[ID != 0].count();
	delete from Nesting_Cut_Detail[ID != 0];
	log.add("Nesting_Cut_Detail " + n + " deleted, " + Nesting_Cut_Detail[ID != 0].count() + " left");
	n = Nesting_Stock_Result[ID != 0].count();
	delete from Nesting_Stock_Result[ID != 0];
	log.add("Nesting_Stock_Result " + n + " deleted, " + Nesting_Stock_Result[ID != 0].count() + " left");
	n = Nesting_Run_Part[ID != 0].count();
	delete from Nesting_Run_Part[ID != 0];
	log.add("Nesting_Run_Part " + n + " deleted, " + Nesting_Run_Part[ID != 0].count() + " left");
	n = Nesting_Run_Header[ID != 0].count();
	delete from Nesting_Run_Header[ID != 0];
	log.add("Nesting_Run_Header " + n + " deleted, " + Nesting_Run_Header[ID != 0].count() + " left");
	n = Purchase_Order_Fittings_Quote_Form[ID != 0].count();
	delete from Purchase_Order_Fittings_Quote_Form[ID != 0];
	log.add("Purchase_Order_Fittings_Quote_Form " + n + " deleted, " + Purchase_Order_Fittings_Quote_Form[ID != 0].count() + " left");
	n = Purchase_Order_Details_Subform[ID != 0].count();
	delete from Purchase_Order_Details_Subform[ID != 0];
	log.add("Purchase_Order_Details_Subform " + n + " deleted, " + Purchase_Order_Details_Subform[ID != 0].count() + " left");
	n = Purchase_Order_Form[ID != 0].count();
	delete from Purchase_Order_Form[ID != 0];
	log.add("Purchase_Order_Form " + n + " deleted, " + Purchase_Order_Form[ID != 0].count() + " left");
	n = MFG_Pending_Purchase_Order[ID != 0].count();
	delete from MFG_Pending_Purchase_Order[ID != 0];
	log.add("MFG_Pending_Purchase_Order " + n + " deleted, " + MFG_Pending_Purchase_Order[ID != 0].count() + " left");
	n = Work_Order_Material_Allocated_Detail_Form[ID != 0].count();
	delete from Work_Order_Material_Allocated_Detail_Form[ID != 0];
	log.add("Work_Order_Material_Allocated_Detail_Form " + n + " deleted, " + Work_Order_Material_Allocated_Detail_Form[ID != 0].count() + " left");
	n = Work_Order_Fittings_Quote_Form[ID != 0].count();
	delete from Work_Order_Fittings_Quote_Form[ID != 0];
	log.add("Work_Order_Fittings_Quote_Form " + n + " deleted, " + Work_Order_Fittings_Quote_Form[ID != 0].count() + " left");
	n = Work_Order_Material_Total_Summaries[ID != 0].count();
	delete from Work_Order_Material_Total_Summaries[ID != 0];
	log.add("Work_Order_Material_Total_Summaries " + n + " deleted, " + Work_Order_Material_Total_Summaries[ID != 0].count() + " left");
	n = Work_Order_Actual_Labor_Details_Form[ID != 0].count();
	delete from Work_Order_Actual_Labor_Details_Form[ID != 0];
	log.add("Work_Order_Actual_Labor_Details_Form " + n + " deleted, " + Work_Order_Actual_Labor_Details_Form[ID != 0].count() + " left");
	n = Work_Order_Actual_Labor_Totals[ID != 0].count();
	delete from Work_Order_Actual_Labor_Totals[ID != 0];
	log.add("Work_Order_Actual_Labor_Totals " + n + " deleted, " + Work_Order_Actual_Labor_Totals[ID != 0].count() + " left");
	n = Job_Form[ID != 0].count();
	delete from Job_Form[ID != 0];
	log.add("Job_Form " + n + " deleted, " + Job_Form[ID != 0].count() + " left");
	n = Customer_RFQ_Acceptance_Detail[ID != 0].count();
	delete from Customer_RFQ_Acceptance_Detail[ID != 0];
	log.add("Customer_RFQ_Acceptance_Detail " + n + " deleted, " + Customer_RFQ_Acceptance_Detail[ID != 0].count() + " left");
	n = Project_Allocate_Quote_Form[ID != 0].count();
	delete from Project_Allocate_Quote_Form[ID != 0];
	log.add("Project_Allocate_Quote_Form " + n + " deleted, " + Project_Allocate_Quote_Form[ID != 0].count() + " left");
	n = Supplier_Verify_Detail[ID != 0].count();
	delete from Supplier_Verify_Detail[ID != 0];
	log.add("Supplier_Verify_Detail " + n + " deleted, " + Supplier_Verify_Detail[ID != 0].count() + " left");
	n = Supplier_Verify_Form[ID != 0].count();
	delete from Supplier_Verify_Form[ID != 0];
	log.add("Supplier_Verify_Form " + n + " deleted, " + Supplier_Verify_Form[ID != 0].count() + " left");
	n = RFQs_Sent[ID != 0].count();
	delete from RFQs_Sent[ID != 0];
	log.add("RFQs_Sent " + n + " deleted, " + RFQs_Sent[ID != 0].count() + " left");
	n = RFQs_Sent_Fittings[ID != 0].count();
	delete from RFQs_Sent_Fittings[ID != 0];
	log.add("RFQs_Sent_Fittings " + n + " deleted, " + RFQs_Sent_Fittings[ID != 0].count() + " left");
	n = Jeffs_Calcs[ID != 0].count();
	delete from Jeffs_Calcs[ID != 0];
	log.add("Jeffs_Calcs " + n + " deleted, " + Jeffs_Calcs[ID != 0].count() + " left");
	n = Fittings_Quote_Subform[ID != 0].count();
	delete from Fittings_Quote_Subform[ID != 0];
	log.add("Fittings_Quote_Subform " + n + " deleted, " + Fittings_Quote_Subform[ID != 0].count() + " left");
	n = Quote_Form[ID != 0].count();
	delete from Quote_Form[ID != 0];
	log.add("Quote_Form " + n + " deleted, " + Quote_Form[ID != 0].count() + " left");
	n = Project_Material_Allocated_Detail_Form[ID != 0].count();
	delete from Project_Material_Allocated_Detail_Form[ID != 0];
	log.add("Project_Material_Allocated_Detail_Form " + n + " deleted, " + Project_Material_Allocated_Detail_Form[ID != 0].count() + " left");
	n = Project_BOM_Fittings_Quote_Form[ID != 0].count();
	delete from Project_BOM_Fittings_Quote_Form[ID != 0];
	log.add("Project_BOM_Fittings_Quote_Form " + n + " deleted, " + Project_BOM_Fittings_Quote_Form[ID != 0].count() + " left");
	n = BOM_Import_Staging[ID != 0].count();
	delete from BOM_Import_Staging[ID != 0];
	log.add("BOM_Import_Staging " + n + " deleted, " + BOM_Import_Staging[ID != 0].count() + " left");
	n = Import_BOM_Form[ID != 0].count();
	delete from Import_BOM_Form[ID != 0];
	log.add("Import_BOM_Form " + n + " deleted, " + Import_BOM_Form[ID != 0].count() + " left");
	n = Project_Bill_Of_Material_Detail_Form[ID != 0].count();
	delete from Project_Bill_Of_Material_Detail_Form[ID != 0];
	log.add("Project_Bill_Of_Material_Detail_Form " + n + " deleted, " + Project_Bill_Of_Material_Detail_Form[ID != 0].count() + " left");
	n = Project_Drawing_Details_Form[ID != 0].count();
	delete from Project_Drawing_Details_Form[ID != 0];
	log.add("Project_Drawing_Details_Form " + n + " deleted, " + Project_Drawing_Details_Form[ID != 0].count() + " left");
	n = Project_Components_Form[ID != 0].count();
	delete from Project_Components_Form[ID != 0];
	log.add("Project_Components_Form " + n + " deleted, " + Project_Components_Form[ID != 0].count() + " left");
	n = Project_Labor_Details_Form[ID != 0].count();
	delete from Project_Labor_Details_Form[ID != 0];
	log.add("Project_Labor_Details_Form " + n + " deleted, " + Project_Labor_Details_Form[ID != 0].count() + " left");
	n = Project_Outsource_Details_Form[ID != 0].count();
	delete from Project_Outsource_Details_Form[ID != 0];
	log.add("Project_Outsource_Details_Form " + n + " deleted, " + Project_Outsource_Details_Form[ID != 0].count() + " left");
	n = AI_Takeoff_Saved[ID != 0].count();
	delete from AI_Takeoff_Saved[ID != 0];
	log.add("AI_Takeoff_Saved " + n + " deleted, " + AI_Takeoff_Saved[ID != 0].count() + " left");
	n = Communication_Log[ID != 0].count();
	delete from Communication_Log[ID != 0];
	log.add("Communication_Log " + n + " deleted, " + Communication_Log[ID != 0].count() + " left");
	n = Quote_Opportunity[ID != 0].count();
	delete from Quote_Opportunity[ID != 0];
	log.add("Quote_Opportunity " + n + " deleted, " + Quote_Opportunity[ID != 0].count() + " left");
	n = MCP_Customer_Project_Form[ID != 0].count();
	delete from MCP_Customer_Project_Form[ID != 0];
	log.add("MCP_Customer_Project_Form " + n + " deleted, " + MCP_Customer_Project_Form[ID != 0].count() + " left");
	// ---------- 2. Test suppliers ----------
	sups = {4111484000006703006,4111484000006489006,4111484000006531006,4111484000006369040,4111484000006566008,4111484000006563036,4111484000006558039,4111484000006558137,4111484000001599007};
	for each  sid in sups
	{
		for each  s in Supplier_Entry_Form[ID == sid]
		{
			nm = s.Company_Name;
			em = ifnull(s.Email,"").toString().trim();
			if(em != "")
			{
				delete from Registration_Form[Admin_Email == em];
			}
			delete from TestRecords[Supplier_ID == sid];
			delete from Supplier_Fitting_Stock[Supplier_ID == sid];
			delete from Manufacture_Supplier_Representative_Matching[Supplier_Entry_Form == sid];
			delete from Quote_Sent_To_Manufacture_Supplier_Status[SUPPLIER == sid];
			delete from Supplier_Representatives[Supplier_Entry_Form == sid];
			delete from Supplier_Locations[Supplier_Entry_Form == sid];
			delete from Supplier_Entry_Form[ID == sid];
			log.add("Supplier deleted: " + nm + ", stock rows left " + TestRecords[Supplier_ID == sid].count());
		}
	}
	// ---------- 3. Test manufacturers ----------
	mfgs = {4111484000006701006,4111484000006629006,4111484000006578006,4111484000006553006,4111484000006534006,4111484000006463006,4111484000006425006,4111484000005653006,4111484000005652006,4111484000005651006,4111484000005650019,4111484000005650006,4111484000004535010,4111484000002155384};
	for each  mid in mfgs
	{
		for each  m in Customer_Entry_Form[ID == mid]
		{
			nm = m.Company_Name;
			em = ifnull(m.Email,"").toString().trim();
			if(em != "")
			{
				delete from Registration_Form[Admin_Email == em];
			}
			delete from Manufacture_Supplier_Representative_Matching[Manufacture == mid];
			delete from Quote_Sent_To_Manufacture_Supplier_Status[MANUFACTURE == mid];
			delete from Company_Representatives[Manufacture == mid];
			delete from Company_Locations[Manaufacture == mid];
			delete from Customer_Entry_Form[ID == mid];
			log.add("Manufacturer deleted: " + nm);
		}
	}
	// ---------- 4. Sentry: the two accounting@ test reps ----------
	delete from Company_Representatives[Email == "accounting@sentrymetal.com" || Email == "accounting@sentrymtal.com"];
	log.add("Sentry accounting@ reps left: " + Company_Representatives[Email == "accounting@sentrymetal.com" || Email == "accounting@sentrymtal.com"].count());
	info log;
}
```

## After it has run
1. **Portal Users:** delete these logins by hand (Zoho has no Deluge call for it):
   matlcompmfggenesis@yahoo.com, blackrockfabrication@mail.com, packersmetals@mail.com,
   matlcompmfg3rep@mail.com, matlcompsupplierotis@yahoo.com, matlcompsuprepbud@proton.me,
   and any other test address still listed. Keep sentrymetal1@gmail.com, edvsentrymfg@gmail.com,
   mwvbuff1315@yahoo.com, matlcompassadminjosh@gmail.com and the real suppliers' logins.
2. **Sentry's login list** (Customer Entry › Sentry › Account User Email): remove
   accounting@sentrymetal.com.
3. **Tell Claude.** Railway is restarted so it forgets the deleted records it holds in memory,
   and the counts are checked through the API.
