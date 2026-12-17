"""A well-formed Glue 4.0 job: no Glue Ops diagnostics expected."""
import sys
from awsglue.utils import getResolvedOptions
from awsglue.context import GlueContext
from awsglue.job import Job
from pyspark.context import SparkContext
from pyspark.sql import functions as F

args = getResolvedOptions(sys.argv, ["JOB_NAME", "input_path", "output_path"])
glueContext = GlueContext(SparkContext.getOrCreate())
spark = glueContext.spark_session
spark.conf.set("spark.sql.sources.partitionOverwriteMode", "dynamic")
logger = glueContext.get_logger()
job = Job(glueContext)
job.init(args["JOB_NAME"], args)

orders = glueContext.create_dynamic_frame.from_options(
    connection_type="s3",
    connection_options={"paths": [args["input_path"]], "groupFiles": "inPartition", "groupSize": "134217728"},
    format="json",
    transformation_ctx="orders_src",
).toDF()

daily = orders.groupBy("order_date", "region").agg(F.sum("amount").alias("revenue"), F.count("*").alias("orders"))
daily.write.mode("overwrite").partitionBy("order_date").parquet(args["output_path"])
logger.info("daily revenue written")
job.commit()
