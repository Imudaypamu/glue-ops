"""Sample AWS Glue job with deliberate issues - open it to see Glue Ops diagnostics."""
import sys
from awsglue.transforms import *
from awsglue.utils import getResolvedOptions
from awsglue.context import GlueContext
from awsglue.dynamicframe import DynamicFrame
from awsglue.job import Job
from pyspark.context import SparkContext
from pyspark.sql import functions as F
from pyspark.sql.functions import udf

args = getResolvedOptions(sys.argv, ["input_path", "env"])
sc = SparkContext()
glueContext = GlueContext(sc)
spark = glueContext.spark_session
job = Job(glueContext)
job.init("sales_etl", args)

orders = glueContext.create_dynamic_frame.from_catalog(database="raw", table_name="orders")
customers = glueContext.create_dynamic_frame.from_options(
    connection_type="s3",
    connection_options={"paths": ["s3://acme-raw/customers/"]},
    format="json",
    transformation_ctx="customers_src",
)

orders_df = orders.toDF()
print("orders:", orders_df.count())


@udf("string")
def tier(amount):
    return "gold" if amount and amount > 1000 else "standard"


enriched = orders_df.join(customers.toDF(), "customer_id").withColumn("tier", tier(F.col("amount")))
spark.sql("SELECT * FROM raw.order_items").createOrReplaceTempView("items")

top = enriched.orderBy(F.desc("amount")).limit(10).collect()

(enriched.repartition(1)
    .write.mode("overwrite")
    .partitionBy("order_date")
    .parquet("s3://acme-curated/sales/"))

out = DynamicFrame.fromDF(enriched, glueContext, "out")
glueContext.write_dynamic_frame.from_options(
    frame=out, connection_type="s3",
    connection_options={"path": "s3://acme-curated/sales_dyf/"},
    format="parquet", transformation_ctx="customers_src")
# job.commit() is missing on purpose
