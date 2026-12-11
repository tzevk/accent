"""Run through capture.sh. All records, including statutory identifiers, are synthetic."""

import calendar
import json
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import frappe
from india_payroll.india_payroll.report.employee_provident_fund_register import (
    employee_provident_fund_register as epf_register,
)


def insert(doctype, **fields):
    return frappe.get_doc({"doctype": doctype, **fields}).insert()


def decimal(value):
    return format(Decimal(str(value)), "f")


def component(name, abbr, **fields):
    return insert(
        "Salary Component",
        salary_component=name,
        salary_component_abbr=abbr,
        type=fields.pop("type", "Earning"),
        **fields,
    ).name


def setup(settings):
    frappe.db.set_single_value(
        "System Settings",
        {
            "country": "India",
            "time_zone": settings["timeZone"],
            "currency_precision": settings["currencyPrecision"],
            "rounding_method": settings["roundingMethod"],
            "enable_telemetry": 0,
        },
    )
    frappe.db.set_single_value(
        "Payroll Settings",
        {
            "payroll_based_on": settings["payrollBasedOn"],
            "include_holidays_in_total_working_days": int(settings["includeHolidaysInWorkingDays"]),
            "enable_multi_company_payroll": int(settings["enableMultiCompanyPayroll"]),
            "enable_lwf": int(settings["enableLwf"]),
            "disable_rounded_total": 0,
        },
    )
    frappe.db.set_single_value("HR Settings", "leave_approver_mandatory_in_leave_application", 0)
    insert(
        "Fiscal Year",
        year="Reference FY 2026",
        year_start_date=settings["fiscalStart"],
        year_end_date=settings["fiscalEnd"],
    )
    holidays = insert(
        "Holiday List",
        holiday_list_name="Reference 501 Holidays",
        from_date=settings["fiscalStart"],
        to_date=settings["fiscalEnd"],
        holidays=[
            {"holiday_date": day, "description": "Synthetic holiday"}
            for day in settings["holidayDates"]
        ],
    )
    if not frappe.db.exists("Warehouse Type", "Transit"):
        # A bare new-site does not run the setup wizard fixtures.
        insert("Warehouse Type", name="Transit")
    company = insert(
        "Company",
        company_name="Reference 501 Payroll",
        abbr="RFP",
        country="India",
        default_currency=settings["currency"],
        default_holiday_list=holidays.name,
    )
    insert(
        "Holiday List Assignment",
        applicable_for="Company",
        assigned_to=company.name,
        holiday_list=holidays.name,
        from_date=settings["fiscalStart"],
    ).submit()
    insert(
        "Payroll Period",
        name="Reference FY 2026",
        company=company.name,
        start_date=settings["fiscalStart"],
        end_date=settings["fiscalEnd"],
    )
    if not frappe.db.exists("Gender", "Male"):
        insert("Gender", gender="Male")
    insert("Activity Type", activity_type="Synthetic Payable Time")
    insert("Leave Type", leave_type_name="Reference Unpaid", is_lwp=1)
    return company


def row(name, **fields):
    abbr = frappe.db.get_value("Salary Component", name, "salary_component_abbr")
    return {"salary_component": name, "abbr": abbr, **fields}


def make_slip(case, index, settings, company, components):
    kind = case["kind"]
    statutory = kind == "statutory"
    frappe.db.set_single_value(
        "Payroll Settings",
        {"enable_esic": int(statutory), "enable_epf": int(statutory), "enable_professional_tax": int(statutory)},
    )
    year, month = map(int, case["month"].split("-"))
    start = date(year, month, 1)
    end = date(year, month, calendar.monthrange(year, month)[1])
    joining = case.get("joiningDate", settings["fiscalStart"])
    employee = insert(
        "Employee",
        first_name=f"Reference Case {index:02}",
        company=company.name,
        date_of_birth="1990-01-01",
        date_of_joining=joining,
        relieving_date=case.get("relievingDate"),
        status="Active",
        gender="Male",
        uan_number=f"{index:012}" if statutory else None,
        pf_name=f"Reference Case {index:02}" if statutory else None,
    )
    if unpaid := case.get("unpaidLeaveDate"):
        insert(
            "Leave Application",
            employee=employee.name,
            leave_type="Reference Unpaid",
            from_date=unpaid,
            to_date=unpaid,
            posting_date=unpaid,
            status="Approved",
            description="Synthetic leave without pay",
        ).submit()

    earnings = []
    deductions = []
    timesheet_fields = {}
    if kind == "hourly":
        timesheet_fields = {
            "salary_slip_based_on_timesheet": 1,
            "salary_component": components["hourly"],
            "hour_rate": float(case["hourRate"]),
        }
        hours = float(case["submittedPayableHours"])
        if hours:
            from_time = datetime(year, month, 2, 9)
            insert(
                "Timesheet",
                employee=employee.name,
                company=company.name,
                time_logs=[{
                    "activity_type": "Synthetic Payable Time",
                    "from_time": from_time,
                    "to_time": from_time + timedelta(hours=hours),
                }],
            ).submit()
    else:
        basic = components["taxable"] if kind == "tax" else components["basic"]
        earnings.append(row(basic, formula="base", amount_based_on_formula=1,
                            depends_on_payment_days=1, is_tax_applicable=int(kind == "tax")))
        for extra in case.get("extraEarnings", []):
            earnings.append(row(
                extra["component"],
                amount=float(extra["amount"]),
                depends_on_payment_days=int(extra["structureDependsOnPaymentDays"]),
                condition=extra.get("condition"),
            ))
        if deduction := case.get("deduction"):
            deductions.append(row(deduction["component"], formula=deduction["formula"], amount_based_on_formula=1))
        if kind == "tax":
            deductions.append(row(components["incomeTax"], variable_based_on_taxable_salary=1))

    structure = insert(
        "Salary Structure",
        name=f"Reference 501 {case['id']}",
        company=company.name,
        currency=settings["currency"],
        payroll_frequency="Monthly",
        is_active="Yes",
        earnings=earnings,
        deductions=deductions,
        **timesheet_fields,
    ).submit()
    assignment = insert(
        "Salary Structure Assignment",
        employee=employee.name,
        salary_structure=structure.name,
        company=company.name,
        currency=settings["currency"],
        from_date=case.get("assignmentDate", joining),
        base=float(case.get("base", 0)),
        employment_state=case.get("employmentState"),
        epf_applicable=int(case.get("epfApplicable", False)),
        contribute_on_actual_pf_wage=int(case.get("contributeOnActualPfWage", False)),
        is_person_with_disability=int(case.get("isPersonWithDisability", False)),
        income_tax_slab=case.get("taxSlab"),
        taxable_earnings_till_date=float(case.get("openingTaxableEarnings", 0)),
        tax_deducted_till_date=float(case.get("openingTaxDeducted", 0)),
    ).submit()
    slip = insert(
        "Salary Slip",
        employee=employee.name,
        company=company.name,
        currency=settings["currency"],
        exchange_rate=1,
        payroll_frequency="Monthly",
        start_date=start,
        end_date=end,
        posting_date=end,
        salary_slip_based_on_timesheet=int(kind == "hourly"),
    )
    if statutory:
        slip.submit()
    return slip.reload(), assignment.reload()


def slip_outcome(slip, assignment):
    def rows(table):
        result = [
            {"component": item.salary_component, "amount": decimal(item.amount)}
            for item in slip.get(table)
        ]
        # Regional hooks (PF, ESI, PT) remove and re-append rows, so their
        # order varies between fresh sites. Earnings keep structure order;
        # the injected tables are canonicalized by component name.
        if table != "earnings":
            result.sort(key=lambda item: item["component"])
        return result

    return {
        "earnings": rows("earnings"),
        "deductions": rows("deductions"),
        "employerContributions": rows("employer_contributions"),
        "workingDays": decimal(slip.total_working_days),
        "paymentDays": decimal(slip.payment_days),
        "leaveWithoutPay": decimal(slip.leave_without_pay),
        "workingHours": decimal(slip.total_working_hours),
        "gross": decimal(slip.gross_pay),
        "totalDeductions": decimal(slip.total_deduction),
        "net": decimal(slip.net_pay),
        "roundedNet": decimal(slip.rounded_total),
        "annualAssignmentCtc": decimal(assignment.ctc),
    }


def capture(fixture_path: str):
    """Return data only from the fresh database created by the wrapper."""
    if frappe.local.site != "accent-501-reference.localhost" or frappe.conf.db_name != "accent501":
        raise RuntimeError("Capture requires the disposable reference site")
    if frappe.get_all("Company", limit=1):
        raise RuntimeError("Capture requires an empty site")

    fixture = json.loads(Path(fixture_path).read_text())
    settings = fixture["settings"]
    company = setup(settings)
    components = {
        "basic": component("Reference Basic Pay", "RFB", depends_on_payment_days=1),
        "hourly": component("Reference Hourly Wages", "RFH"),
        "taxable": component("Reference Taxable Earnings", "RFT", is_tax_applicable=1),
    }
    # The RFI master is created with the tax case below. Created upfront, HRMS
    # auto-adds master tax components to every new slip (add_tax_components).
    outcomes = {}
    for index, case in enumerate(fixture["cases"], start=1):
        if case["kind"] == "accent-blocker":
            continue
        if case["kind"] == "tax" and "incomeTax" not in components:
            components["incomeTax"] = component(
                "Reference Income Tax", "RFI", type="Deduction",
                variable_based_on_taxable_salary=1)
        for extra_index, extra in enumerate(case.get("extraEarnings", []), start=1):
            component(extra["component"], f"RFX{extra_index}",
                      depends_on_payment_days=int(extra["masterDependsOnPaymentDays"]))
        if deduction := case.get("deduction"):
            # Master default is payment-days dependent. SalaryStructure then
            # overwrites the row flag from the master and rejects a formula
            # that also references a prorated component, so set it explicitly.
            component(deduction["component"], "RFD", type="Deduction",
                      depends_on_payment_days=0)
        slip, assignment = make_slip(case, index, settings, company, components)
        outcomes[case["id"]] = {"slip": slip_outcome(slip, assignment)}
        if case["kind"] == "statutory":
            filters = {
                "company": company.name,
                "month": calendar.month_name[slip.start_date.month],
                "year": str(slip.start_date.year),
            }
            outcomes[case["id"]]["ecr"] = epf_register.get_ecr_file(filters)

    return {
        "provenance": "captured-frappe",
        "settings": settings,
        "outcomes": outcomes,
    }
