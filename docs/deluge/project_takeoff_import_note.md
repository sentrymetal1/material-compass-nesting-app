# AI take-off import note → project page

Field: **Add Notes**, link name `AI_Takeoff_Import_Note`, on the **QUOTE TOTALS** tab (added by Mark 2026-12-01).
Server: `GET /api/takeoff/import-note/<project ID>` (server/index.js). Approve on the take-off writes the note;
the first open after the BOM import also sets galvanizing and surface area on the BOM (once).

## Block 1 — NEW workflow "Load Take-off Import Note": MCP_Customer_Project_Form › Load of the form › Edited

```
// ---- How the AI take-off went into this project -> AI_Takeoff_Import_Note ----
showNote = false;
if(input.ID != null)
{
	noteResp = invokeurl
	[
		url :"https://material-compass-nesting-app-production.up.railway.app/api/takeoff/import-note/" + input.ID
		type :GET
	];
	noteMap = ifnull(noteResp,"").toString().toMap();
	if(noteMap != null && noteMap.get("found") == true)
	{
		input.AI_Takeoff_Import_Note = noteMap.get("html");
		showNote = true;
	}
}
if(showNote)
{
	show AI_Takeoff_Import_Note;
}
else
{
	hide AI_Takeoff_Import_Note;
}
```

## Block 2 — your tab-switch workflow (User input of `Tabs`)

In the **QUOTE TOTALS** branch:

```
if(ifnull(input.AI_Takeoff_Import_Note,"") != "")
{
	show AI_Takeoff_Import_Note;
}
```

In every OTHER tab's branch:

```
hide AI_Takeoff_Import_Note;
```
